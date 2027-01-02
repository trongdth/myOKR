//! Persisted ids for records written without a usable one.
//!
//! A task, todo or comment whose `id` is missing, blank, not a string, a
//! desktop placeholder (`missing-task-3`) or a repeat of an earlier one in the
//! same list gets `legacy-<hash of its content>`. The hash leaves ids out, so
//! every copy of a record (this device, another one, either side of a fold)
//! gets the same id. The vectors in `tests/fixtures/legacy_id_vectors.json`
//! pin the derivation down for both apps.

use std::collections::HashSet;

use automerge::transaction::Transaction;
use automerge::{Automerge, ObjId, ObjType, ReadDoc, Value as AmValue};
use serde_json::Value as JsonValue;

use crate::doc_codec::{
    canonical_json_number_from_f64, get_root_list, hash_hex_64_utf16, is_synthetic_missing_id,
    put_text_lww, read_map_to_json, read_plain_str, run_tx,
};

const PREFIX: &str = "legacy-";
const CHILD_LISTS: [&str; 2] = ["todos", "comments"];

/// Gives every task, todo and comment a usable id, as its own commit. A doc
/// that needs none gets no change.
pub fn backfill(doc: &mut Automerge) -> Result<(), String> {
    run_tx(doc, "Give legacy records ids", backfill_tx).map(|_| ())
}

/// [`backfill`] for the load and merge paths: a doc that cannot be given ids is
/// still a good doc, and an error there would send it to corruption recovery.
pub fn backfill_or_keep(doc: &mut Automerge) {
    if let Err(e) = backfill(doc) {
        eprintln!("myOKR: could not give legacy records ids: {e}");
    }
}

/// [`backfill`] for a task list held as JSON, such as one branch of a conflict.
pub fn backfill_json(tasks: &mut JsonValue) -> Result<(), String> {
    backfill_json_list(tasks)?;
    for task in tasks.as_array_mut().into_iter().flatten() {
        for key in CHILD_LISTS {
            if let Some(list) = task.get_mut(key) {
                backfill_json_list(list)?;
            }
        }
    }
    Ok(())
}

fn backfill_json_list(list: &mut JsonValue) -> Result<(), String> {
    let Some(items) = list.as_array_mut() else {
        return Ok(());
    };
    let mut maps: Vec<&mut JsonValue> = items.iter_mut().filter(|v| v.is_object()).collect();
    let ids: Vec<Option<&str>> = maps
        .iter()
        .map(|m| m.get("id").and_then(JsonValue::as_str))
        .collect();
    let planned = plan_ids(&ids, |i| Ok(maps[i].clone()))?;
    for (map, id) in maps.iter_mut().zip(planned) {
        if let Some(id) = id {
            map["id"] = JsonValue::String(id);
        }
    }
    Ok(())
}

/// [`backfill`] inside a transaction of the caller's.
pub fn backfill_tx(tx: &mut Transaction<'_>) -> Result<(), String> {
    let Some(tasks) = get_root_list(tx, "tasks") else {
        return Ok(());
    };
    backfill_list(tx, &tasks)?;
    for (task, _) in records(tx, &tasks) {
        for key in CHILD_LISTS {
            if let Ok(Some((AmValue::Object(ObjType::List), list))) = tx.get(&task, key) {
                backfill_list(tx, &list)?;
            }
        }
    }
    Ok(())
}

/// The maps of a list with their current string ids.
fn records<D: ReadDoc>(doc: &D, list: &ObjId) -> Vec<(ObjId, Option<String>)> {
    let mut out = Vec::new();
    for item in doc.list_range(list, ..) {
        let obj = item.id();
        if matches!(item.value.into_value(), AmValue::Object(ObjType::Map)) {
            let id = read_plain_str(doc, &obj, "id");
            out.push((obj, id));
        }
    }
    out
}

fn backfill_list(tx: &mut Transaction<'_>, list: &ObjId) -> Result<(), String> {
    let found = records(tx, list);
    let ids: Vec<Option<&str>> = found.iter().map(|(_, id)| id.as_deref()).collect();
    let planned = plan_ids(&ids, |i| read_map_to_json(tx, &found[i].0))?;
    for ((obj, _), id) in found.iter().zip(planned) {
        if let Some(id) = id {
            put_text_lww(tx, obj, "id", &id)?;
        }
    }
    Ok(())
}

/// Whether `id` can identify a record as it stands.
fn is_usable(id: &str) -> bool {
    !id.trim().is_empty() && !is_synthetic_missing_id(id)
}

/// For each record of one list, the id it must be given, or `None` when it
/// keeps its own. `content` reads record `i`, and is called only when needed.
fn plan_ids(
    ids: &[Option<&str>],
    mut content: impl FnMut(usize) -> Result<JsonValue, String>,
) -> Result<Vec<Option<String>>, String> {
    let mut taken: HashSet<String> = HashSet::new();
    // Every id that stays is taken before any is derived.
    let keeps: Vec<bool> = ids
        .iter()
        .map(|id| id.is_some_and(|id| is_usable(id) && taken.insert(id.to_owned())))
        .collect();
    let mut planned = Vec::with_capacity(ids.len());
    for (i, keep) in keeps.into_iter().enumerate() {
        if keep {
            planned.push(None);
            continue;
        }
        let mut canonical = String::new();
        write_content(&mut canonical, &content(i)?);
        let base = format!("{PREFIX}{}", hash_hex_64_utf16(&canonical));
        let mut id = base.clone();
        let mut n = 0;
        while !taken.insert(id.clone()) {
            n += 1;
            id = format!("{base}-{n}");
        }
        planned.push(Some(id));
    }
    Ok(planned)
}

/// JSON with no `id` and no `null` member at any depth, keys in UTF-16 order
/// and integral floats as integers: what a JavaScript client can rebuild.
fn write_content(out: &mut String, value: &JsonValue) {
    match value {
        JsonValue::Object(map) => {
            let mut members: Vec<(&String, &JsonValue)> = map
                .iter()
                .filter(|(k, v)| k.as_str() != "id" && !v.is_null())
                .collect();
            members.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
            out.push('{');
            for (i, (key, member)) in members.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&JsonValue::String(key.clone()).to_string());
                out.push(':');
                write_content(out, member);
            }
            out.push('}');
        }
        JsonValue::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_content(out, item);
            }
            out.push(']');
        }
        JsonValue::Number(n) => {
            let integral = n
                .as_f64()
                .filter(|_| n.is_f64())
                .and_then(canonical_json_number_from_f64);
            out.push_str(&integral.as_ref().unwrap_or(n).to_string());
        }
        other => out.push_str(&other.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value as JsonValue};

    use crate::api::automerge_ops::AutomergeDocHandle;

    /// A doc holding `tasks` exactly as given (no ids added).
    fn doc_with(tasks: &JsonValue) -> AutomergeDocHandle {
        let handle = AutomergeDocHandle::new_empty();
        handle
            .set_root_property("tasks".to_owned(), tasks.to_string())
            .unwrap();
        handle
    }

    /// What opening that doc from disk gives.
    fn opened(tasks: &JsonValue) -> AutomergeDocHandle {
        AutomergeDocHandle::load_bytes(doc_with(tasks).save_full().unwrap()).unwrap()
    }

    fn tasks_of(handle: &AutomergeDocHandle) -> Vec<JsonValue> {
        serde_json::from_str(&handle.get_property("tasks".to_owned()).unwrap()).unwrap()
    }

    fn ids(records: &JsonValue) -> Vec<&str> {
        records
            .as_array()
            .map(|a| a.iter().map(|r| r["id"].as_str().unwrap_or("")).collect())
            .unwrap_or_default()
    }

    fn titles(tasks: &[JsonValue]) -> Vec<&str> {
        tasks.iter().map(|t| t["title"].as_str().unwrap()).collect()
    }

    /// Saves what the UI does: the list it had read, and the list it wants.
    fn save(handle: &AutomergeDocHandle, read: &[JsonValue], wanted: &[JsonValue]) -> bool {
        handle
            .apply_tasks_diff_in_place(json!(read).to_string(), json!(wanted).to_string())
            .unwrap()
    }

    const AT: &str = "2026-01-01T00:00:00.000Z";

    #[test]
    fn deleting_a_task_leaves_another_one_created_at_the_same_time() {
        let a = json!({"title": "A", "createdAt": AT});
        let b = json!({"title": "B", "createdAt": AT});
        let c = json!({"title": "C", "createdAt": AT});
        // The screen read [A, B]; sync then turned the doc into [B, C].
        let read = tasks_of(&opened(&json!([a, b])));
        let live = opened(&json!([b, c]));

        save(&live, &read, &read[1..]);

        assert_eq!(titles(&tasks_of(&live)), ["B", "C"]);
    }

    #[test]
    fn editing_a_task_leaves_another_one_created_at_the_same_time() {
        let a = json!({"title": "A", "createdAt": AT});
        let c = json!({"title": "C", "createdAt": AT, "description": "C data"});
        // The screen read [A]; sync then turned the doc into [C].
        let read = tasks_of(&opened(&json!([a])));
        let live = opened(&json!([c]));
        let mut wanted = read.clone();
        wanted[0]["title"] = json!("A2");

        save(&live, &read, &wanted);

        let after = tasks_of(&live);
        assert_eq!(titles(&after), ["C", "A2"]);
        assert_eq!(after[0]["description"], "C data");
        assert!(after[1].get("description").is_none(), "{}", after[1]);
    }

    #[test]
    fn deleting_one_task_and_renaming_another_keeps_the_other_devices_edit() {
        let list = json!([{"title": "A"}, {"title": "B"}, {"title": "K"}]);
        let live = opened(&list);
        let read = tasks_of(&live);
        // Sync brings the other device's note on B; the screen has not reloaded.
        let mut synced = read.clone();
        synced[1]["description"] = json!("remote description");
        save(&live, &read, &synced);

        let mut wanted = read[1..].to_vec();
        wanted[0]["title"] = json!("B-local");
        save(&live, &read, &wanted);

        let after = tasks_of(&live);
        assert_eq!(titles(&after), ["B-local", "K"]);
        assert_eq!(after[0]["description"], "remote description");
    }

    #[test]
    fn tasks_that_trade_places_keep_the_order_shown() {
        let task = |title: &str, category: &str| {
            json!({"title": title, "category": category, "createdAt": AT})
        };
        let live = opened(&json!([
            task("x", "schedule"),
            task("a", "delete"),
            task("b", "do"),
            task("y", "schedule"),
            task("z", "schedule"),
            task("w", "schedule"),
            task("c", "do"),
            task("d", "delete"),
        ]));
        let read = tasks_of(&live);
        let order = ["x", "c", "d", "y", "z", "w", "a", "b"];
        let wanted: Vec<JsonValue> = order
            .iter()
            .map(|title| read.iter().find(|t| t["title"] == *title).unwrap().clone())
            .collect();

        save(&live, &read, &wanted);

        assert_eq!(titles(&tasks_of(&live)), order);
    }

    #[test]
    fn every_order_the_screen_saves_is_the_order_the_doc_holds() {
        let list = json!([
            {"title": "one", "category": "delete"},
            {"title": "two", "category": "do"},
            {"title": "three", "category": "delete"},
            {"title": "four", "category": "schedule"},
            {"title": "five", "category": "delegate"},
        ]);
        let bytes = doc_with(&list).save_full().unwrap();
        for pick in 0..120usize {
            let live = AutomergeDocHandle::load_bytes(bytes.clone()).unwrap();
            let read = tasks_of(&live);
            let mut left = read.clone();
            let mut wanted = Vec::new();
            let mut code = pick;
            while !left.is_empty() {
                let i = code % left.len();
                code /= left.len();
                wanted.push(left.remove(i));
            }

            save(&live, &read, &wanted);

            assert_eq!(titles(&tasks_of(&live)), titles(&wanted), "order {pick}");
        }
    }

    #[test]
    fn a_save_after_opening_carries_the_ids_it_builds_on() {
        let mut disk = doc_with(&json!([{"title": "A"}])).save_full().unwrap();
        let handle = AutomergeDocHandle::load_bytes(disk.clone()).unwrap();
        let read = tasks_of(&handle);
        let mut wanted = read.clone();
        wanted[0]["title"] = json!("A2");
        assert!(save(&handle, &read, &wanted));
        disk.extend(handle.save_incremental().unwrap());

        let again = tasks_of(&AutomergeDocHandle::load_bytes(disk).unwrap());
        assert_eq!(titles(&again), ["A2"]);
        assert_eq!(again[0]["id"], read[0]["id"]);
    }

    #[test]
    fn a_doc_that_needs_no_id_opens_unchanged() {
        let keyed = json!([{"id": "a", "title": "A", "todos": [{"id": "td", "text": "x"}]}]);
        assert!(!opened(&keyed).has_unsaved_changes().unwrap());

        let empty = AutomergeDocHandle::new_empty();
        empty.set_root_property("walkthroughState".to_owned(), "\"done\"".to_owned()).unwrap();
        let reopened = AutomergeDocHandle::load_bytes(empty.save_full().unwrap()).unwrap();
        assert!(!reopened.has_unsaved_changes().unwrap());
    }

    #[test]
    fn identical_tasks_are_edited_and_deleted_one_at_a_time() {
        let twin = json!({"title": "T"});
        let live = opened(&json!([twin, twin]));
        let read = tasks_of(&live);
        let mut wanted = read.clone();
        wanted[1]["isCompleted"] = json!(true);
        save(&live, &read, &wanted);

        let after = tasks_of(&live);
        assert!(after[0].get("isCompleted").is_none(), "{}", after[0]);
        assert_eq!(after[1]["isCompleted"], true);

        save(&live, &after, &after[..1]);
        assert_eq!(tasks_of(&live), after[..1]);
    }

    #[test]
    fn the_second_of_two_tasks_sharing_an_id_can_be_deleted() {
        let live = opened(&json!([{"id": "X", "title": "first"}, {"id": "X", "title": "second"}]));
        let read = tasks_of(&live);

        save(&live, &read, &read[..1]);

        assert_eq!(titles(&tasks_of(&live)), ["first"]);
    }

    /// Syncs `remote` into `local` and returns what would be written to disk.
    fn merged(
        local: &AutomergeDocHandle,
        remote: Vec<u8>,
        has_persisted_doc: bool,
    ) -> (String, Vec<JsonValue>) {
        let candidate = local.prepare_remote_merge(remote, has_persisted_doc).unwrap();
        let on_disk = AutomergeDocHandle::load_bytes(candidate.full_snapshot).unwrap();
        assert!(
            !on_disk.has_unsaved_changes().unwrap(),
            "the snapshot still holds records with no id"
        );
        (candidate.mode, tasks_of(&candidate.handle))
    }

    #[test]
    fn a_fold_matches_this_devices_records_with_the_remote_copy_of_them() {
        let both = json!({"title": "A", "createdAt": AT, "todos": [{"text": "x"}]});
        let local = opened(&json!([both, {"title": "B"}]));
        // A doc with no shared history, written before ids were given.
        let remote = doc_with(&json!([both, {"title": "C"}])).save_full().unwrap();

        let (mode, tasks) = merged(&local, remote, true);

        assert_eq!(mode, "folded");
        assert_eq!(titles(&tasks), ["A", "C", "B"]);
        assert_eq!(ids(&tasks[0]["todos"]).len(), 1);
    }

    #[test]
    fn records_arriving_with_a_merge_get_ids() {
        let base = doc_with(&json!([])).save_full().unwrap();
        let local = AutomergeDocHandle::load_bytes(base.clone()).unwrap();
        let other = AutomergeDocHandle::load_bytes(base).unwrap();
        other
            .set_root_property("tasks".to_owned(), json!([{"title": "A"}]).to_string())
            .unwrap();

        let (mode, tasks) = merged(&local, other.save_full().unwrap(), true);

        assert_eq!(mode, "merged");
        assert_eq!(tasks[0]["id"], "legacy-d16400e2d6c1895c");
    }

    #[test]
    fn records_adopted_on_a_first_sync_get_ids() {
        let remote = doc_with(&json!([{"title": "A"}])).save_full().unwrap();

        let (mode, tasks) = merged(&AutomergeDocHandle::new_empty(), remote, false);

        assert_eq!(mode, "adopted");
        assert_eq!(tasks[0]["id"], "legacy-d16400e2d6c1895c");
    }

    /// Two devices that each created the `tasks` list, then synced. Automerge
    /// keeps `winner`'s list, and the other one is folded into it.
    fn synced_lists(winner: &JsonValue, loser: &JsonValue) -> Vec<JsonValue> {
        let base = AutomergeDocHandle::new_empty();
        base.set_root_property("walkthroughState".to_owned(), "\"new\"".to_owned())
            .unwrap();
        let base = base.save_full().unwrap();
        let ahead = AutomergeDocHandle::load_bytes(base.clone()).unwrap();
        let behind = AutomergeDocHandle::load_bytes(base).unwrap();
        // Later ops win a conflict.
        ahead
            .set_root_property("walkthroughState".to_owned(), "\"done\"".to_owned())
            .unwrap();
        ahead.set_root_property("tasks".to_owned(), winner.to_string()).unwrap();
        behind.set_root_property("tasks".to_owned(), loser.to_string()).unwrap();

        let (mode, tasks) = merged(&behind, ahead.save_full().unwrap(), true);
        assert_eq!(mode, "merged");
        tasks
    }

    #[test]
    fn concurrent_lists_keep_one_copy_of_a_record_only_one_side_gave_an_id() {
        let legacy = json!([{"title": "A", "todos": [{"text": "x"}]}]);
        let keyed = opened(&legacy);
        let keyed = json!(tasks_of(&keyed));
        let only_in_loser = json!([keyed[0], {"title": "B"}]);

        assert_eq!(titles(&synced_lists(&keyed, &legacy)), ["A"]);
        assert_eq!(titles(&synced_lists(&legacy, &keyed)), ["A"]);
        assert_eq!(titles(&synced_lists(&legacy, &only_in_loser)), ["A", "B"]);
    }

    #[test]
    fn imported_records_get_ids() {
        let handle = AutomergeDocHandle::new_empty();

        handle
            .replace_all_data_atomic(json!({"tasks": [{"title": "A"}]}).to_string(), false)
            .unwrap();

        assert_eq!(tasks_of(&handle)[0]["id"], "legacy-d16400e2d6c1895c");
    }

    #[test]
    fn records_recovered_from_chunks_get_ids() {
        let bytes = doc_with(&json!([{"title": "A"}])).save_full().unwrap();

        let recovered = AutomergeDocHandle::recover_chunks(bytes).unwrap();

        assert_eq!(recovered.chunks_recovered, 1);
        assert_eq!(tasks_of(&recovered.handle)[0]["id"], "legacy-d16400e2d6c1895c");
    }

    #[test]
    fn opening_a_doc_gives_records_the_ids_of_the_shared_vectors() {
        let vectors: Vec<JsonValue> = serde_json::from_str(include_str!(
            "../tests/fixtures/legacy_id_vectors.json"
        ))
        .unwrap();
        for vector in vectors {
            let name = vector["name"].as_str().unwrap();
            let loaded = tasks_of(&opened(&vector["tasks"]));
            let expected = vector["expected"].as_array().unwrap();
            assert_eq!(loaded.len(), expected.len(), "{name}");
            for (task, want) in loaded.iter().zip(expected) {
                assert_eq!(task["id"], want["id"], "{name}: {task}");
                for child in ["todos", "comments"] {
                    if want.get(child).is_some() {
                        assert_eq!(json!(ids(&task[child])), want[child], "{name}: {task}");
                    }
                }
            }
        }
    }
}
