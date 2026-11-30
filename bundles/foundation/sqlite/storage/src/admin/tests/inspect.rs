//! S87a: `Inspect`'s `document` scope (N1), its `entries` scope (N2), its
//! refusals before any I/O (N3), and its one read transaction (N4), over the
//! store of [`full_store`]; S88a: an unset scope is the only scope refused
//! for its kind. Its helpers serve [`super::scopes`] too.

use std::sync::mpsc;

use crate::{
    admin::inspect::{check, inspect},
    v2::{
        InspectDocument, InspectEntries, InspectItem, InspectRaw, InspectRequest, InspectResponse,
        InspectTuples, inspect_request::Scope as Asked, inspect_response::Part,
    },
};

use super::*;

/// The most bytes of one `InspectResponse.chunk`.
pub(super) const CHUNK_MAX: usize = 1_048_576;

pub(super) fn asked(scope: Asked) -> InspectRequest {
    InspectRequest { scope: Some(scope) }
}

fn of_document(type_id: &str, id: &str) -> InspectRequest {
    asked(Asked::Document(InspectDocument {
        r#type: type_id.to_owned(),
        id: id.to_owned(),
    }))
}

fn of_entries(stream: &str, after: u32, limit: u32) -> InspectRequest {
    asked(Asked::Entries(InspectEntries {
        stream: stream.to_owned(),
        after_sequence: after,
        limit,
    }))
}

/// One record `Inspect` answered: its item, its value, and the size of each
/// of its chunks.
#[derive(Debug)]
pub(super) struct Record {
    pub(super) item: InspectItem,
    pub(super) value: Vec<u8>,
    pub(super) chunks: Vec<usize>,
}

/// The parts of one `Inspect`, grouped per record.
pub(super) fn records(parts: Vec<InspectResponse>) -> Vec<Record> {
    let mut records: Vec<Record> = Vec::new();
    for part in parts {
        match part.part.expect("a part") {
            Part::Item(item) => records.push(Record {
                item,
                value: Vec::new(),
                chunks: Vec::new(),
            }),
            Part::Chunk(bytes) => {
                let record = records.last_mut().expect("a chunk after an item");
                record.chunks.push(bytes.len());
                record.value.extend_from_slice(&bytes);
            }
        }
    }
    records
}

/// `check` then `inspect` of `request` in one read transaction of `engine`.
pub(super) async fn inspected(
    engine: &SqliteEngine,
    request: InspectRequest,
) -> Result<Vec<Record>, ContractError> {
    let scope = check(&request)?;
    engine
        .read(move |txn| {
            let mut parts = Vec::new();
            inspect(txn, &scope, &mut |part| {
                parts.push(part);
                ControlFlow::Continue(())
            })?;
            Ok(parts)
        })
        .await
        .map(records)
}

pub(super) fn string(text: &str) -> Value {
    Value {
        kind: Some(Kind::StringValue(text.to_owned())),
    }
}

/// The JSON object of `record_json`.
pub(super) fn json(item: &InspectItem) -> serde_json::Map<String, serde_json::Value> {
    match serde_json::from_str(&item.record_json).expect("record_json is JSON") {
        serde_json::Value::Object(fields) => fields,
        other => panic!("record_json is not an object: {other}"),
    }
}

#[tokio::test]
async fn a_document_is_one_item_then_its_value_in_chunks() {
    let (_dir, engine) = full_store().await;
    let value = big_note("Second", "red", BIG);

    let records = inspected(&engine, of_document(NOTE, "n2"))
        .await
        .expect("the inspect succeeds");

    assert_eq!(records.len(), 1);
    let record = &records[0];
    assert_eq!(record.item.key, layout::document("a", NOTE, "n2"));
    assert_eq!(record.item.prefix, "a");
    assert_eq!(
        record.item.tuple,
        vec![string("doc"), string(NOTE), string("n2")]
    );
    assert!(record.item.version > 0.0);
    assert_eq!(record.item.version, record.item.version.trunc());
    let fields = json(&record.item);
    assert_eq!(fields.get("revision"), Some(&serde_json::json!(9)));
    assert_eq!(
        fields.get("updatedAt"),
        Some(&serde_json::json!(UPDATED_SECOND))
    );
    assert_eq!(fields.get("valueSize"), Some(&serde_json::json!(BIG)));
    assert!(!fields.contains_key("chunk"));
    assert_eq!(record.item.value_size as usize, BIG);
    assert!(
        record
            .chunks
            .iter()
            .all(|&size| (1..=CHUNK_MAX).contains(&size)),
        "chunk sizes {:?}",
        record.chunks
    );
    assert_eq!(record.value, value);
}

#[tokio::test]
async fn a_small_document_is_answered_whole() {
    let (_dir, engine) = full_store().await;

    let records = inspected(&engine, of_document(NOTE, "n1"))
        .await
        .expect("the inspect succeeds");

    assert_eq!(records.len(), 1);
    assert_eq!(records[0].value, note("First", "red"));
    assert_eq!(
        json(&records[0].item).get("revision"),
        Some(&serde_json::json!(4))
    );
}

#[tokio::test]
async fn an_absent_document_answers_nothing() {
    let (_dir, engine) = full_store().await;

    let records = inspected(&engine, of_document(NOTE, "missing"))
        .await
        .expect("the inspect succeeds");

    assert!(records.is_empty());
}

#[tokio::test]
async fn entries_are_answered_after_a_sequence_up_to_the_limit() {
    let (_dir, engine) = full_store().await;

    let second = inspected(&engine, of_entries(STREAM, 1, 1))
        .await
        .expect("the inspect succeeds");
    let all = inspected(&engine, of_entries(STREAM, 0, 1000))
        .await
        .expect("the inspect succeeds");

    assert_eq!(second.len(), 1);
    assert_eq!(second[0].item.key, layout::entry("a", STREAM, 2));
    assert_eq!(second[0].item.prefix, "a");
    assert_eq!(second[0].value, event(2));
    assert_eq!(second[0].item.value_size as usize, event(2).len());
    let fields = json(&second[0].item);
    assert_eq!(
        fields.get("createdAt"),
        Some(&serde_json::json!(created(2)))
    );
    assert!(!fields.contains_key("chunk"));
    assert_eq!(
        all.iter()
            .map(|record| record.item.key.clone())
            .collect::<Vec<_>>(),
        (1..=3)
            .map(|sequence| layout::entry("a", STREAM, sequence))
            .collect::<Vec<_>>()
    );
    assert_eq!(
        all.iter()
            .map(|record| record.value.clone())
            .collect::<Vec<_>>(),
        (1..=3).map(event).collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn entries_past_the_head_answer_nothing() {
    let (_dir, engine) = full_store().await;

    let records = inspected(&engine, of_entries(STREAM, 10, 5))
        .await
        .expect("a read past the head is not an error");

    assert!(records.is_empty());
}

pub(super) fn refused(request: &InspectRequest) -> ContractError {
    check(request).expect_err("the request is refused")
}

#[test]
fn an_unset_scope_is_invalid_and_tuples_and_raw_are_served() {
    let unset = refused(&InspectRequest { scope: None });

    assert_eq!(
        (unset.code.as_str(), unset.message.as_str()),
        ("invalid_input", "An Inspect request names a scope.")
    );
    assert!(
        check(&asked(Asked::Tuples(InspectTuples {
            bundle: "a".to_owned(),
            tuple: Vec::new(),
            after: Vec::new(),
            limit: 10,
        })))
        .is_ok()
    );
    assert!(
        check(&asked(Asked::Raw(InspectRaw {
            start: b"a/".to_vec(),
            end: b"a0".to_vec(),
            limit: 10,
        })))
        .is_ok()
    );
}

#[test]
fn a_limit_is_one_to_one_thousand() {
    let zero = refused(&of_entries(STREAM, 0, 0));
    let over = refused(&of_entries(STREAM, 0, 1001));

    assert_eq!(
        (zero.code.as_str(), zero.message.as_str()),
        ("invalid_input", "An Inspect limit is 1 to 1000; 0 is not.")
    );
    assert_eq!(over.code, "limit_exceeded");
    assert_eq!(detail_str(&over, "limit").as_deref(), Some("rangeLimit"));
    assert_eq!(
        over.message,
        "An Inspect limit is at most 1000; 1001 is not."
    );
    assert!(check(&of_entries(STREAM, 0, 1000)).is_ok());
    assert!(check(&of_entries(STREAM, 0, 1)).is_ok());
}

#[test]
fn ids_follow_the_rules_of_keys_and_streams() {
    let long_type = format!("a.{}", "x".repeat(127));
    let type_error = refused(&of_document(&long_type, "x"));
    let stream_error = refused(&of_entries("not a stream", 0, 10));

    assert_eq!(type_error.code, "invalid_input");
    assert_eq!(
        detail_str(&type_error, "type").as_deref(),
        Some(long_type.as_str())
    );
    assert_eq!(stream_error.code, "invalid_stream");
    assert!(check(&of_document(&format!("a.{}", "x".repeat(126)), "x")).is_ok());
}

#[test]
fn a_type_of_the_platform_is_invalid() {
    let error = refused(&of_document("doric.x/v1", "x"));

    assert_eq!(error.code, "invalid_input");
}

#[tokio::test]
async fn an_inspect_reads_one_transaction_while_a_write_commits() {
    let (_dir, engine) = full_store().await;
    let scope = check(&of_document(NOTE, "n2")).expect("the request is valid");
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
        let written = import(&engine, requests).await;
        let _ = go.send(());
        written
    };
    let (parts, written) = tokio::join!(read, write);

    written.expect("the write commits while the read is open");
    let records = records(parts.expect("the inspect succeeds"));
    assert_eq!(records.len(), 1);
    assert_eq!(
        json(&records[0].item).get("revision"),
        Some(&serde_json::json!(9))
    );
    assert_eq!(records[0].value, big_note("Second", "red", BIG));
    let later = inspected(&engine, of_document(NOTE, "n2"))
        .await
        .expect("the inspect succeeds");
    assert_eq!(later[0].value, note("Second", "red"));
}
