//! Rule-4/5/6 chunk-framed Automerge corruption recovery and lossless compaction.

use automerge::transaction::Transactable;
use automerge::{Automerge, ObjId, ObjType, ReadDoc, ScalarValue, Value as AmValue, ROOT};
use sha2::{Digest, Sha256};

use crate::doc_codec::{err, is_unsafe_key, put_text_lww, run_tx, MAX_DEPTH};

const CHUNK_MAGIC: [u8; 4] = [0x85, 0x6F, 0x4A, 0x83];

pub struct ChunkRecoveryResult {
    pub doc: Automerge,
    pub chunks_recovered: u32,
    pub applied_changes: u64,
    pub chunks_skipped: u32,
}

/// Decodes a bounded ULEB128 unsigned 64-bit integer from `slice`, returning
/// `Some((value, bytes_consumed))`. Rejects sequences > 10 bytes or overflow.
fn decode_uleb128(slice: &[u8]) -> Option<(u64, usize)> {
    let mut result: u64 = 0;
    let mut shift: u32 = 0;
    for (idx, &byte) in slice.iter().enumerate() {
        if idx >= 10 {
            return None;
        }
        if idx == 9 && byte > 0x01 {
            return None;
        }
        result |= ((byte & 0x7F) as u64) << shift;
        if (byte & 0x80) == 0 {
            return Some((result, idx + 1));
        }
        shift += 7;
    }
    None
}

/// Scans `raw` for Automerge chunks (`magic 85 6F 4A 83` + 4B SHA-256 checksum
/// prefix + 1B chunk type + ULEB128 payload length + payload) and applies valid
/// chunks incrementally to a fresh `Automerge` doc.
///
/// Key safety invariants:
/// - For `0x00` (Document) and `0x01` (Uncompressed Change), verifies the 4-byte
///   SHA-256 checksum prefix over `&raw[pos + 8..chunk_end]` before calling
///   `load_incremental`.
/// - For `0x02` (DEFLATE-compressed Change), Automerge hashes the *uncompressed*
///   payload, so validation is delegated directly to `doc.load_incremental(chunk)`.
/// - Counts a chunk as recovered **only** when `doc.stats().num_changes` actually
///   increases (preventing orphan-chunk `Ok(0)` from skipping `.bak` recovery).
/// - On invalid header/checksum, advances `pos += 1` (never `+= 4`); on an
///   accepted chunk, jumps `pos = chunk_end` (skipping false magic inside payload).
pub fn recover_from_chunks(raw: &[u8]) -> ChunkRecoveryResult {
    let mut doc = Automerge::new();
    let mut chunks_recovered: u32 = 0;
    let mut chunks_skipped: u32 = 0;
    let mut pos: usize = 0;

    while pos + 9 <= raw.len() {
        if raw[pos..pos + 4] != CHUNK_MAGIC {
            pos += 1;
            continue;
        }

        let checksum_prefix = &raw[pos + 4..pos + 8];
        let chunk_type = raw[pos + 8];
        if !matches!(chunk_type, 0x00 | 0x01 | 0x02 | 0x03) {
            chunks_skipped += 1;
            pos += 1;
            continue;
        }

        let Some((payload_len_u64, uleb_len)) = decode_uleb128(&raw[pos + 9..]) else {
            chunks_skipped += 1;
            pos += 1;
            continue;
        };
        let Ok(payload_len) = usize::try_from(payload_len_u64) else {
            chunks_skipped += 1;
            pos += 1;
            continue;
        };
        let Some(payload_start) = pos.checked_add(9).and_then(|v| v.checked_add(uleb_len)) else {
            chunks_skipped += 1;
            pos += 1;
            continue;
        };
        let Some(chunk_end) = payload_start.checked_add(payload_len) else {
            chunks_skipped += 1;
            pos += 1;
            continue;
        };
        if chunk_end > raw.len() {
            chunks_skipped += 1;
            pos += 1;
            continue;
        }

        // Uncompressed document (0x00), change (0x01), and v3 bundle (0x03)
        // checksum covers chunk_type || uleb128_len || payload.
        // Compressed change (0x02) hashes the uncompressed bytes, so validate
        // decompression + checksum via `Change::from_bytes` before accepting
        // (preventing a corrupt/false-magic 0x02 header from jumping over valid
        // trailing chunks when `load_incremental` swallows errors into Ok(0)).
        let chunk_slice = &raw[pos..chunk_end];
        if matches!(chunk_type, 0x00 | 0x01 | 0x03) {
            let digest = Sha256::digest(&raw[pos + 8..chunk_end]);
            if &digest[..4] != checksum_prefix {
                chunks_skipped += 1;
                pos += 1;
                continue;
            }
        } else if automerge::Change::from_bytes(chunk_slice.to_vec()).is_err() {
            chunks_skipped += 1;
            pos += 1;
            continue;
        }

        let before_changes = doc.stats().num_changes;
        match doc.load_incremental(chunk_slice) {
            Ok(_) => {
                let after_changes = doc.stats().num_changes;
                if after_changes > before_changes {
                    chunks_recovered += 1;
                } else {
                    chunks_skipped += 1;
                }
                pos = chunk_end;
            }
            Err(_) => {
                chunks_skipped += 1;
                pos += 1;
            }
        }
    }

    let applied_changes = doc.stats().num_changes;
    ChunkRecoveryResult {
        doc,
        chunks_recovered,
        applied_changes,
        chunks_skipped,
    }
}

/// Rebuilds a brand-new `Automerge` doc (fresh actor ID, zero change history)
/// copying all materialized root keys directly from Automerge values:
/// - Upgrades any legacy `ScalarValue::Str` to `ObjType::Text` for Desktop parity.
/// - Preserves `Counter`, `Timestamp`, `Bytes`, `Int`, `Uint`, `F64`, `Boolean`,
///   `Null`, and unknown future root keys losslessly without JSON round-tripping.
pub fn compact_doc(source: &Automerge) -> Result<Automerge, String> {
    let mut compacted = Automerge::new();
    run_tx(&mut compacted, "Compact document", |tx| {
        copy_map_entries(source, &ROOT, tx, &ROOT, 0)
    })?;
    Ok(compacted)
}

fn copy_map_entries(
    src: &Automerge,
    src_obj: &ObjId,
    tx: &mut automerge::transaction::Transaction<'_>,
    dst_obj: &ObjId,
    depth: usize,
) -> Result<(), String> {
    if depth > MAX_DEPTH {
        return Err(err("MAX_DEPTH", "Compaction nesting exceeds maximum depth"));
    }
    for key in src.keys(src_obj) {
        if is_unsafe_key(&key) {
            continue;
        }
        if let Ok(Some((val, child_id))) = src.get(src_obj, key.as_str()) {
            copy_value_to_map(src, val, &child_id, tx, dst_obj, &key, depth + 1)?;
        }
    }
    Ok(())
}

fn copy_list_entries(
    src: &Automerge,
    src_list: &ObjId,
    tx: &mut automerge::transaction::Transaction<'_>,
    dst_list: &ObjId,
    depth: usize,
) -> Result<(), String> {
    if depth > MAX_DEPTH {
        return Err(err("MAX_DEPTH", "Compaction nesting exceeds maximum depth"));
    }
    let len = src.length(src_list);
    for i in 0..len {
        match src.get(src_list, i) {
            Ok(Some((val, child_id))) => {
                copy_value_to_list(src, val, &child_id, tx, dst_list, i, depth + 1)?;
            }
            Ok(None) => {
                tx.insert(dst_list, i, ())
                    .map_err(|e| err("WRITE_ERROR", e))?;
            }
            Err(e) => return Err(err("READ_ERROR", e)),
        }
    }
    Ok(())
}

fn copy_value_to_map(
    src: &Automerge,
    val: AmValue<'_>,
    src_child_id: &ObjId,
    tx: &mut automerge::transaction::Transaction<'_>,
    dst_obj: &ObjId,
    key: &str,
    depth: usize,
) -> Result<(), String> {
    match val {
        AmValue::Object(ObjType::Text) => {
            let text = src.text(src_child_id).map_err(|e| err("READ_ERROR", e))?;
            put_text_lww(tx, dst_obj, key, &text)
        }
        AmValue::Object(ObjType::Map | ObjType::Table) => {
            let dst_child = tx
                .put_object(dst_obj, key, ObjType::Map)
                .map_err(|e| err("WRITE_ERROR", e))?;
            copy_map_entries(src, src_child_id, tx, &dst_child, depth)
        }
        AmValue::Object(ObjType::List) => {
            let dst_child = tx
                .put_object(dst_obj, key, ObjType::List)
                .map_err(|e| err("WRITE_ERROR", e))?;
            copy_list_entries(src, src_child_id, tx, &dst_child, depth)
        }
        AmValue::Scalar(s) => match s.as_ref() {
            ScalarValue::Str(smol) => put_text_lww(tx, dst_obj, key, smol.as_str()),
            other => tx
                .put(dst_obj, key, other.clone())
                .map_err(|e| err("WRITE_ERROR", e)),
        },
    }
}

fn copy_value_to_list(
    src: &Automerge,
    val: AmValue<'_>,
    src_child_id: &ObjId,
    tx: &mut automerge::transaction::Transaction<'_>,
    dst_list: &ObjId,
    index: usize,
    depth: usize,
) -> Result<(), String> {
    match val {
        AmValue::Object(ObjType::Text) => {
            let text = src.text(src_child_id).map_err(|e| err("READ_ERROR", e))?;
            let dst_text = tx
                .insert_object(dst_list, index, ObjType::Text)
                .map_err(|e| err("WRITE_ERROR", e))?;
            if !text.is_empty() {
                tx.splice_text(&dst_text, 0, 0, &text)
                    .map_err(|e| err("WRITE_ERROR", e))?;
            }
            Ok(())
        }
        AmValue::Object(ObjType::Map | ObjType::Table) => {
            let dst_child = tx
                .insert_object(dst_list, index, ObjType::Map)
                .map_err(|e| err("WRITE_ERROR", e))?;
            copy_map_entries(src, src_child_id, tx, &dst_child, depth)
        }
        AmValue::Object(ObjType::List) => {
            let dst_child = tx
                .insert_object(dst_list, index, ObjType::List)
                .map_err(|e| err("WRITE_ERROR", e))?;
            copy_list_entries(src, src_child_id, tx, &dst_child, depth)
        }
        AmValue::Scalar(s) => match s.as_ref() {
            ScalarValue::Str(smol) => {
                let dst_text = tx
                    .insert_object(dst_list, index, ObjType::Text)
                    .map_err(|e| err("WRITE_ERROR", e))?;
                if !smol.is_empty() {
                    tx.splice_text(&dst_text, 0, 0, smol.as_str())
                        .map_err(|e| err("WRITE_ERROR", e))?;
                }
                Ok(())
            }
            other => tx
                .insert(dst_list, index, other.clone())
                .map_err(|e| err("WRITE_ERROR", e)),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::doc_codec::{put_json_field, read_map_to_json, read_plain_str, EntityKind};
    use serde_json::json;

    #[test]
    fn recovers_snapshot_plus_uncompressed_and_compressed_chunks_with_truncated_tail() {
        let mut doc = Automerge::new();
        run_tx(&mut doc, "c1", |tx| {
            put_json_field(tx, &ROOT, "title", &json!("base"), EntityKind::Root, 0)
        })
        .unwrap();
        let snap = doc.save();
        let heads1 = doc.get_heads();

        // Large repetitive change compressed via Change::bytes() triggers DEFLATE chunk type 0x02.
        let big_note = "focus-session-notes-".repeat(200);
        run_tx(&mut doc, "c2-big", |tx| {
            put_json_field(tx, &ROOT, "bigNote", &json!(big_note), EntityKind::Root, 0)
        })
        .unwrap();
        let mut ch2 = doc.get_changes(&heads1)[0].clone();
        let inc_compressed = ch2.bytes().into_owned();
        assert!(
            inc_compressed.len() > 9 && inc_compressed[8] == 0x02,
            "expected Automerge compressed change chunk 0x02, got type {:?}",
            inc_compressed.get(8)
        );
        let heads2 = doc.get_heads();

        run_tx(&mut doc, "c3-small", |tx| {
            put_json_field(tx, &ROOT, "small", &json!("ok"), EntityKind::Root, 0)
        })
        .unwrap();
        let inc_uncompressed = doc.save_after(&heads2);
        assert_eq!(inc_uncompressed[8], 0x01);
        let heads3 = doc.get_heads();

        run_tx(&mut doc, "c4-tail", |tx| {
            put_json_field(tx, &ROOT, "tail", &json!("dropped"), EntityKind::Root, 0)
        })
        .unwrap();
        let inc4 = doc.save_after(&heads3);

        // Build corrupt file: valid snap (0x00) + valid compressed (0x02) + valid uncompressed (0x01) + truncated tail.
        let mut corrupt = Vec::new();
        corrupt.extend_from_slice(&snap);
        corrupt.extend_from_slice(&inc_compressed);
        corrupt.extend_from_slice(&inc_uncompressed);
        corrupt.extend_from_slice(&inc4[..inc4.len() / 2]);

        let recovered = recover_from_chunks(&corrupt);
        assert_eq!(recovered.chunks_recovered, 3);
        assert!(recovered.applied_changes >= 3);
        assert!(recovered.chunks_skipped >= 1);
        assert_eq!(
            read_plain_str(&recovered.doc, &ROOT, "title").as_deref(),
            Some("base")
        );
        assert_eq!(
            read_plain_str(&recovered.doc, &ROOT, "bigNote").as_deref(),
            Some(big_note.as_str())
        );
        assert_eq!(
            read_plain_str(&recovered.doc, &ROOT, "small").as_deref(),
            Some("ok")
        );
        assert_eq!(read_plain_str(&recovered.doc, &ROOT, "tail"), None);
    }

    #[test]
    fn orphan_chunk_without_parent_reports_zero_applied_changes() {
        let mut doc = Automerge::new();
        run_tx(&mut doc, "c1", |tx| {
            put_json_field(tx, &ROOT, "a", &json!("1"), EntityKind::Root, 0)
        })
        .unwrap();
        let heads1 = doc.get_heads();
        run_tx(&mut doc, "c2", |tx| {
            put_json_field(tx, &ROOT, "b", &json!("2"), EntityKind::Root, 0)
        })
        .unwrap();
        let orphan_inc = doc.save_after(&heads1);

        // Corrupt doc chunk followed only by orphaned incremental chunk.
        let mut bytes = vec![0x85, 0x6F, 0x4A, 0x83, 0, 0, 0, 0, 0x00, 0x04, 1, 2, 3, 4];
        bytes.extend_from_slice(&orphan_inc);

        let res = recover_from_chunks(&bytes);
        assert_eq!(
            res.applied_changes, 0,
            "orphan chunk must NOT count as recovered data (must trigger .bak fallback)"
        );
        assert_eq!(res.chunks_recovered, 0);
    }

    #[test]
    fn malicious_uleb128_overflow_does_not_panic() {
        let mut nasty = Vec::new();
        nasty.extend_from_slice(&CHUNK_MAGIC);
        nasty.extend_from_slice(&[0, 0, 0, 0, 0x01]);
        nasty.extend_from_slice(&[0xFF; 20]); // runaway varint
        let res = recover_from_chunks(&nasty);
        assert_eq!(res.applied_changes, 0);
        assert_eq!(res.chunks_recovered, 0);
    }

    #[test]
    fn compact_doc_shrinks_history_upgrades_scalar_str_and_preserves_unknown_keys() {
        let mut doc = Automerge::new();
        for i in 0..50 {
            run_tx(&mut doc, "churn", |tx| {
                tx.put(ROOT, "legacy", format!("v{i}"))
                    .map_err(|e| e.to_string())?;
                tx.put(ROOT, "counter", ScalarValue::counter(i))
                    .map_err(|e| e.to_string())?;
                tx.put(ROOT, "ts", ScalarValue::Timestamp(1_700_000_000 + i))
                    .map_err(|e| e.to_string())?;
                Ok(())
            })
            .unwrap();
        }
        let bloated = doc.save();
        let compacted = compact_doc(&doc).unwrap();
        let slim = compacted.save();

        assert!(slim.len() < bloated.len());
        assert_eq!(compacted.stats().num_changes, 1);
        // Legacy ScalarValue::Str upgraded to ObjType::Text!
        assert!(matches!(
            compacted.get(ROOT, "legacy").unwrap(),
            Some((AmValue::Object(ObjType::Text), _))
        ));
        assert_eq!(
            read_plain_str(&compacted, &ROOT, "legacy").as_deref(),
            Some("v49")
        );
        // Counter & Timestamp preserved natively!
        assert!(matches!(
            compacted.get(ROOT, "counter").unwrap(),
            Some((AmValue::Scalar(s), _)) if matches!(s.as_ref(), ScalarValue::Counter(_))
        ));
        assert!(matches!(
            compacted.get(ROOT, "ts").unwrap(),
            Some((AmValue::Scalar(s), _)) if matches!(s.as_ref(), ScalarValue::Timestamp(_))
        ));
        let j = read_map_to_json(&compacted, &ROOT).unwrap();
        assert_eq!(j["counter"], 49);
    }

    #[test]
    fn false_magic_corrupt_0x02_header_does_not_leap_over_valid_trailing_chunk() {
        let mut doc = Automerge::new();
        run_tx(&mut doc, "c1", |tx| {
            put_json_field(tx, &ROOT, "first", &json!("one"), EntityKind::Root, 0)
        })
        .unwrap();
        let snap = doc.save();
        let heads1 = doc.get_heads();

        run_tx(&mut doc, "c2", |tx| {
            put_json_field(tx, &ROOT, "second", &json!("two"), EntityKind::Root, 0)
        })
        .unwrap();
        let inc2 = doc.save_after(&heads1);

        // Build: [valid 0x00 snap] [corrupt 0x02 header whose length covers inc2] [valid 0x01 inc2]
        let fake_len = (inc2.len() + 3) as u8;
        let mut stream = Vec::new();
        stream.extend_from_slice(&snap);
        stream.extend_from_slice(&CHUNK_MAGIC);
        stream.extend_from_slice(&[0xAA, 0xBB, 0xCC, 0xDD, 0x02, fake_len, 0xDE, 0xAD, 0xBE]);
        stream.extend_from_slice(&inc2);

        let res = recover_from_chunks(&stream);
        assert_eq!(res.chunks_recovered, 2);
        assert_eq!(
            read_plain_str(&res.doc, &ROOT, "second").as_deref(),
            Some("two"),
            "valid trailing chunk after corrupt 0x02 header must be recovered"
        );
    }
}
