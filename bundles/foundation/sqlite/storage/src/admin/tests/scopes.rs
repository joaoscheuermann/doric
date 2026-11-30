//! S88a: `Inspect`'s `tuples` scope over a bundle's documents (X1), its
//! `after` and `limit` (X2), the prefix `doric` (X3); the `raw` scope over a
//! bundle's every record (X4); a set of 2 MiB (X5); keys that do not decode
//! (X6); a broken record (X7); and one read transaction (X9); in
//! [`refusals`], the refusals of both scopes and their empty ranges (X8).

mod refusals;

use std::sync::mpsc;

use super::{
    inspect::{CHUNK_MAX, Record, asked, inspected, json, records, string},
    schemas::padded_set,
    *,
};
use crate::{
    admin::inspect::{check, inspect},
    keys::{self, Element},
    v2::{InspectRaw, InspectRequest, InspectTuples, inspect_request::Scope as Asked},
};

pub(super) fn of_tuples(
    bundle: &str,
    tuple: Vec<Value>,
    after: Vec<u8>,
    limit: u32,
) -> InspectRequest {
    asked(Asked::Tuples(InspectTuples {
        bundle: bundle.to_owned(),
        tuple,
        after,
        limit,
    }))
}

pub(super) fn of_raw(start: &[u8], end: &[u8], limit: u32) -> InspectRequest {
    asked(Asked::Raw(InspectRaw {
        start: start.to_vec(),
        end: end.to_vec(),
        limit,
    }))
}

pub(super) fn number(value: f64) -> Value {
    Value {
        kind: Some(Kind::NumberValue(value)),
    }
}

/// The strings of `texts`, as a tuple.
fn strings(texts: &[&str]) -> Vec<Value> {
    texts.iter().map(|text| string(text)).collect()
}

/// The keys of `records`, in the order answered.
fn keys_of(records: &[Record]) -> Vec<Vec<u8>> {
    records
        .iter()
        .map(|record| record.item.key.clone())
        .collect()
}

/// The record of `key` among `records`.
fn record_of<'a>(records: &'a [Record], key: &[u8]) -> &'a Record {
    records
        .iter()
        .find(|record| record.item.key == key)
        .unwrap_or_else(|| panic!("no record for {}", doric_sqlite::hex(key)))
}

/// Asserts that `record` is answered raw: no `record_json`, and its value,
/// whole, is `value`.
fn assert_raw(record: &Record, value: &[u8]) {
    assert!(
        record.item.record_json.is_empty(),
        "{}",
        record.item.record_json
    );
    assert_eq!(record.item.value_size as usize, value.len());
    assert_eq!(record.value, value);
}

/// Asserts that `record` is a layout record with no chunk: its `record_json`
/// set, `value_size` 0 and no chunk.
fn assert_record_only(record: &Record) {
    assert!(!record.item.record_json.is_empty());
    assert_eq!(record.item.value_size, 0);
    assert!(record.chunks.is_empty(), "chunks {:?}", record.chunks);
}

/// `check` then `inspect` of `request`: the parts emitted, grouped per
/// record, and the outcome of the read, which may fail after them.
async fn parts_then_outcome(
    engine: &SqliteEngine,
    request: InspectRequest,
) -> (Vec<Record>, Result<(), ContractError>) {
    let scope = check(&request).expect("the request is valid");
    let (parts, outcome) = engine
        .read(move |txn| {
            let mut parts = Vec::new();
            let outcome = inspect(txn, &scope, &mut |part| {
                parts.push(part);
                ControlFlow::Continue(())
            });
            Ok((parts, outcome))
        })
        .await
        .expect("the read transaction opens");
    (records(parts), outcome)
}

#[tokio::test]
async fn tuples_answer_a_types_documents_in_key_order_with_their_values() {
    let (_dir, engine) = full_store().await;

    let documents = inspected(
        &engine,
        of_tuples("a", strings(&["doc", NOTE]), Vec::new(), 1000),
    )
    .await
    .expect("the inspect succeeds");
    let chunks = inspected(
        &engine,
        of_tuples("a", strings(&["doc.chunk", NOTE, "n2"]), Vec::new(), 1000),
    )
    .await
    .expect("the inspect succeeds");

    assert_eq!(
        keys_of(&documents),
        vec![
            layout::document("a", NOTE, "n1"),
            layout::document("a", NOTE, "n2")
        ]
    );
    for (record, id, revision, value) in [
        (&documents[0], "n1", 4, note("First", "red")),
        (&documents[1], "n2", 9, big_note("Second", "red", BIG)),
    ] {
        assert_eq!(record.item.prefix, "a");
        assert_eq!(record.item.tuple, strings(&["doc", NOTE, id]));
        let fields = json(&record.item);
        assert_eq!(fields.get("revision"), Some(&serde_json::json!(revision)));
        assert!(!fields.contains_key("chunk"));
        assert_eq!(record.item.value_size as usize, value.len());
        assert_eq!(record.value, value);
        assert!(record.chunks.iter().all(|&size| size <= CHUNK_MAX));
    }
    assert_eq!(
        keys_of(&chunks),
        vec![
            layout::chunk("a", NOTE, "n2", 1),
            layout::chunk("a", NOTE, "n2", 2)
        ]
    );
    for (record, n) in chunks.iter().zip([1.0, 2.0]) {
        let mut tuple = strings(&["doc.chunk", NOTE, "n2"]);
        tuple.push(number(n));
        assert_eq!(record.item.tuple, tuple);
        let stored = value_of(&engine, record.item.key.clone())
            .await
            .expect("the chunk is stored");
        assert_raw(record, &stored);
    }
}

#[tokio::test]
async fn tuples_continue_after_a_key_and_stop_at_the_limit_with_every_chunk() {
    let (_dir, engine) = full_store().await;
    let tuple = || strings(&["doc", NOTE]);
    let first = layout::document("a", NOTE, "n1");
    let second = layout::document("a", NOTE, "n2");

    let after_first = inspected(&engine, of_tuples("a", tuple(), first.clone(), 1000))
        .await
        .expect("the inspect succeeds");
    let one = inspected(&engine, of_tuples("a", tuple(), Vec::new(), 1))
        .await
        .expect("the inspect succeeds");
    let one_after_first = inspected(&engine, of_tuples("a", tuple(), first.clone(), 1))
        .await
        .expect("the inspect succeeds");
    let after_before_the_range = inspected(&engine, of_tuples("a", tuple(), b"a".to_vec(), 1000))
        .await
        .expect("an after before the range is not an error");
    let after_past_the_range = inspected(&engine, of_tuples("a", tuple(), b"b".to_vec(), 1000))
        .await
        .expect("an after past the range is not an error");

    assert_eq!(keys_of(&after_first), vec![second.clone()]);
    assert_eq!(keys_of(&one), vec![first.clone()]);
    assert_eq!(one[0].value, note("First", "red"));
    assert_eq!(keys_of(&one_after_first), vec![second]);
    assert_eq!(one_after_first[0].value, big_note("Second", "red", BIG));
    assert_eq!(after_before_the_range.len(), 2);
    assert!(after_past_the_range.is_empty());
}

#[tokio::test]
async fn tuples_of_doric_answer_its_keys_raw() {
    let (_dir, engine) = open_temp();
    let key = keys::key(
        "doric",
        &[
            Element::String("meta".to_owned()),
            Element::String("layout".to_owned()),
        ],
    )
    .expect("a key");
    put_raw(&engine, key.clone(), b"marker".to_vec()).await;

    let records = inspected(
        &engine,
        of_tuples("doric", strings(&["meta"]), Vec::new(), 10),
    )
    .await
    .expect("the inspect succeeds");

    assert_eq!(keys_of(&records), vec![key]);
    assert_eq!(records[0].item.prefix, "doric");
    assert_eq!(records[0].item.tuple, strings(&["meta", "layout"]));
    assert_raw(&records[0], b"marker");
}

#[tokio::test]
async fn raw_answers_every_record_of_a_range_as_its_kind_says() {
    let (_dir, engine) = full_store().await;
    let under_a: Vec<Vec<u8>> = all_keys(&engine)
        .await
        .into_iter()
        .filter(|key| key.starts_with(b"a/"))
        .collect();

    let records = inspected(&engine, of_raw(b"a/", b"a/\xFF", 1000))
        .await
        .expect("the inspect succeeds");

    assert_eq!(keys_of(&records), under_a);
    for record in &records {
        assert_eq!(record.item.prefix, "a");
    }
    // A declaration, a head and a mark: the record alone.
    let declaration = record_of(&records, &layout::declaration("a", NOTE));
    assert_record_only(declaration);
    assert_eq!(
        json(&declaration.item).get("messageType"),
        Some(&serde_json::json!("fixture.v1.Note"))
    );
    let head = record_of(&records, &layout::head("a", STREAM));
    assert_record_only(head);
    assert_eq!(
        json(&head.item).get("lastSequence"),
        Some(&serde_json::json!(3))
    );
    let marks = layout::under("a", &["stream.mark", STREAM]);
    let mark: Vec<&Record> = records
        .iter()
        .filter(|record| record.item.key >= marks.start && record.item.key < marks.end)
        .collect();
    assert_eq!(mark.len(), 1);
    let mark = mark[0];
    let position_bytes: [u8; 8] = mark.item.key[mark.item.key.len() - 8..]
        .try_into()
        .expect("eight bytes");
    let position = u64::from_be_bytes(position_bytes) as f64;
    assert_eq!(mark.item.key, layout::mark("a", STREAM, position));
    assert_eq!(
        mark.item.tuple,
        vec![string("stream.mark"), string(STREAM), number(position)]
    );
    assert_record_only(mark);
    let mark_fields = json(&mark.item);
    assert_eq!(
        mark_fields.get("afterSequence"),
        Some(&serde_json::json!(1))
    );
    assert_eq!(mark_fields.get("atSequence"), Some(&serde_json::json!(3)));
    // An entry and a blob: the header without `chunk`, then the whole value.
    let entry = record_of(&records, &layout::entry("a", STREAM, 2));
    assert_eq!(
        json(&entry.item).get("createdAt"),
        Some(&serde_json::json!(created(2)))
    );
    assert!(!json(&entry.item).contains_key("chunk"));
    assert_eq!(entry.item.value_size as usize, event(2).len());
    assert_eq!(entry.value, event(2));
    let blob_value = blob_bytes();
    let blob = record_of(&records, &layout::blob("a", &sha256(&blob_value)));
    let blob_fields = json(&blob.item);
    assert_eq!(
        blob_fields.get("size"),
        Some(&serde_json::json!(blob_value.len()))
    );
    assert!(!blob_fields.contains_key("chunk"));
    assert_eq!(blob.item.value_size as usize, blob_value.len());
    assert_eq!(blob.value, blob_value);
    assert!(blob.chunks.iter().all(|&size| size <= CHUNK_MAX));
    // A schema, `schema.current` and an index entry: raw.
    let set = documents_set(NOTE_INDEXES);
    let hash = sha256(&set);
    let schema_key = layout::schema("a", hash.strip_prefix("sha256:").expect("a prefix"));
    assert_raw(record_of(&records, &schema_key), &set);
    let current = record_of(&records, &layout::current("a"));
    let stored_current = value_of(&engine, layout::current("a"))
        .await
        .expect("schema.current");
    assert_raw(current, &stored_current);
    let index = records
        .iter()
        .find(|record| record.item.tuple.first() == Some(&string("idx")))
        .expect("an index entry");
    let stored_index = value_of(&engine, index.item.key.clone())
        .await
        .expect("the index entry");
    assert_raw(index, &stored_index);
}

#[tokio::test]
async fn a_set_of_two_mib_is_one_item_then_two_chunks() {
    let (_dir, engine) = open_temp();
    let set = padded_set(2_097_152);
    import(&engine, vec![start("a", set.clone())])
        .await
        .expect("the set imports");
    let hash = sha256(&set);
    let hex = hash.strip_prefix("sha256:").expect("a prefix");

    let records = inspected(
        &engine,
        of_tuples("a", strings(&["schema", hex]), Vec::new(), 1),
    )
    .await
    .expect("the inspect succeeds");

    assert_eq!(keys_of(&records), vec![layout::schema("a", hex)]);
    assert_eq!(records[0].item.value_size, 2_097_152);
    assert_eq!(records[0].chunks, vec![1_048_576, 1_048_576]);
    assert_eq!(records[0].value, set);
}

#[tokio::test]
async fn keys_that_do_not_decode_have_an_empty_tuple_and_a_raw_value() {
    let (_dir, engine) = open_temp();
    put_raw(&engine, b"ab".to_vec(), b"no slash".to_vec()).await;
    put_raw(&engine, b"a/\xFE".to_vec(), b"no tuple".to_vec()).await;

    let no_slash = inspected(&engine, of_raw(b"ab", b"ab\x00", 10))
        .await
        .expect("the inspect succeeds");
    let no_tuple = inspected(&engine, of_raw(b"a/\xFE", b"a/\xFF", 10))
        .await
        .expect("the inspect succeeds");

    assert_eq!(keys_of(&no_slash), vec![b"ab".to_vec()]);
    assert_eq!(no_slash[0].item.prefix, "");
    assert!(no_slash[0].item.tuple.is_empty());
    assert_raw(&no_slash[0], b"no slash");
    assert_eq!(keys_of(&no_tuple), vec![b"a/\xFE".to_vec()]);
    assert_eq!(no_tuple[0].item.prefix, "a");
    assert!(no_tuple[0].item.tuple.is_empty());
    assert_raw(&no_tuple[0], b"no tuple");
}

#[tokio::test]
async fn a_header_that_does_not_decode_is_raw_and_a_missing_chunk_is_internal() {
    let (_dir, engine) = full_store().await;
    let first = layout::document("a", NOTE, "n1");
    put_raw(&engine, first.clone(), vec![0xFF, 0xFF, 0xFF]).await;
    delete_raw(&engine, layout::chunk("a", NOTE, "n2", 1)).await;

    let broken = inspected(
        &engine,
        of_raw(&first, &[first.as_slice(), &[0]].concat(), 10),
    )
    .await
    .expect("the inspect succeeds");
    let (parts, outcome) = parts_then_outcome(
        &engine,
        of_tuples("a", strings(&["doc", NOTE, "n2"]), Vec::new(), 10),
    )
    .await;

    assert_eq!(keys_of(&broken), vec![first]);
    assert_eq!(broken[0].item.tuple, strings(&["doc", NOTE, "n1"]));
    assert_raw(&broken[0], &[0xFF, 0xFF, 0xFF]);
    assert_eq!(keys_of(&parts), vec![layout::document("a", NOTE, "n2")]);
    assert_eq!(
        outcome.expect_err("the missing chunk fails the read").code,
        "internal"
    );
}

#[tokio::test]
async fn tuples_read_one_transaction_while_a_write_commits() {
    let (_dir, engine) = full_store().await;
    let scope = check(&of_tuples("a", strings(&["doc", NOTE]), Vec::new(), 1000))
        .expect("the request is valid");
    let (seen, first_item) = tokio::sync::oneshot::channel();
    let (go, wait) = mpsc::channel::<()>();

    let read = engine.read(move |txn| {
        let mut seen = Some(seen);
        let mut parts = Vec::new();
        inspect(txn, &scope, &mut |part| {
            if let Some(seen) = seen.take() {
                let _ = seen.send(());
                let _ = wait.recv();
            }
            parts.push(part);
            ControlFlow::Continue(())
        })?;
        Ok(parts)
    });
    let write = async {
        let _ = first_item.await;
        let mut requests = vec![start("a", Vec::new())];
        requests.extend(valued(
            document(NOTE, "n2", 10.0, UPDATED_FIRST),
            &note("Second", "red"),
        ));
        requests.extend(valued(
            document(NOTE, "n3", 1.0, UPDATED_FIRST),
            &note("Third", "red"),
        ));
        let written = import(&engine, requests).await;
        let _ = go.send(());
        written
    };
    let (parts, written) = tokio::join!(read, write);

    written.expect("the write commits while the read is open");
    let records = records(parts.expect("the inspect succeeds"));
    assert_eq!(
        keys_of(&records),
        vec![
            layout::document("a", NOTE, "n1"),
            layout::document("a", NOTE, "n2")
        ]
    );
    assert_eq!(records[1].value, big_note("Second", "red", BIG));
}
