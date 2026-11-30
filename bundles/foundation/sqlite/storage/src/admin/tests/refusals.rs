//! S87a: `Import`'s refusals before any I/O (I3): each call is refused with
//! its code and the record's key, and a store it is applied to stays as it
//! was.

use super::*;
use crate::{
    commit::{APPEND_BYTES, DOCUMENT_BYTES, ITEMS},
    testing::{PLAIN, detail_num},
};

/// The error of checking `requests`, which must be refused.
fn refused(requests: Vec<ImportRequest>) -> ContractError {
    checked(requests).expect_err("the call is refused")
}

/// `refused(requests)`, after asserting that importing them into a new
/// store changes none of its keys.
async fn refused_on_a_store(requests: Vec<ImportRequest>) -> ContractError {
    let (_dir, engine) = open_temp();
    let before = all_keys(&engine).await;
    let error = import(&engine, requests.clone())
        .await
        .expect_err("the call is refused");
    assert_eq!(all_keys(&engine).await, before);
    assert_eq!(refused(requests), error);
    error
}

/// `start` of `a` with no set, then `rest`.
fn after_start(rest: Vec<ImportRequest>) -> Vec<ImportRequest> {
    let mut requests = vec![start("a", Vec::new())];
    requests.extend(rest);
    requests
}

#[tokio::test]
async fn a_call_with_no_item_is_refused() {
    let error = refused_on_a_store(Vec::new()).await;

    assert_eq!(error.code, "invalid_input");
    assert_eq!(error.message, "An Import holds at least its ImportStart.");
}

#[tokio::test]
async fn an_item_with_no_case_is_refused() {
    let error = refused_on_a_store(after_start(vec![ImportRequest { item: None }])).await;

    assert_eq!(error.code, "invalid_input");
    assert_eq!(error.message, "An Import item has no case set.");
}

#[tokio::test]
async fn a_call_starts_with_one_start() {
    let first = refused_on_a_store(valued(document(PLAIN, "p", 1.0, UPDATED_FIRST), b"v")).await;
    let second = refused_on_a_store(vec![start("a", Vec::new()), start("a", Vec::new())]).await;

    assert_eq!(
        (first.code.as_str(), first.message.as_str()),
        ("invalid_input", "An Import starts with an ImportStart.")
    );
    assert_eq!(
        (second.code.as_str(), second.message.as_str()),
        (
            "invalid_input",
            "An Import holds one ImportStart, its first item."
        )
    );
}

#[tokio::test]
async fn an_owner_is_a_bundle_id_other_than_doric() {
    for owner in ["", "doric", "A"] {
        let error = refused_on_a_store(vec![start(owner, Vec::new())]).await;

        assert_eq!(error.code, "invalid_input", "owner {owner:?}");
        assert_eq!(detail_str(&error, "owner").as_deref(), Some(owner));
        assert_eq!(
            error.message,
            format!("An Import's owner is a bundle id other than doric; \"{owner}\" is not.")
        );
    }
}

#[tokio::test]
async fn a_chunk_follows_a_document_an_entry_or_a_blob() {
    let after_start_alone = refused_on_a_store(after_start(vec![chunk(b"x")])).await;
    let after_head = refused_on_a_store(after_start(vec![head(STREAM, 1.0), chunk(b"x")])).await;
    let after_mark =
        refused_on_a_store(after_start(vec![truncation(STREAM, 0.0, 0.0), chunk(b"x")])).await;

    for error in [after_start_alone, after_head, after_mark] {
        assert_eq!(error.code, "invalid_input");
        assert_eq!(
            error.message,
            "A chunk must follow a document, an entry or a blob."
        );
    }
}

#[tokio::test]
async fn a_type_of_another_namespace_is_not_owned() {
    let error = refused_on_a_store(after_start(valued(
        document("b.note/v1", "x", 1.0, UPDATED_FIRST),
        b"v",
    )))
    .await;

    assert_eq!(error.code, "not_owner");
    assert_eq!(detail_str(&error, "type").as_deref(), Some("b.note/v1"));
    assert_eq!(detail_str(&error, "id").as_deref(), Some("x"));
}

#[tokio::test]
async fn a_revision_is_a_whole_number_from_one() {
    for revision in [0.0, 1.5, 4_294_967_296.0] {
        let error = refused_on_a_store(after_start(valued(
            document(PLAIN, "p", revision, UPDATED_FIRST),
            b"v",
        )))
        .await;

        assert_eq!(error.code, "invalid_input", "revision {revision}");
        assert_eq!(detail_str(&error, "type").as_deref(), Some(PLAIN));
        assert_eq!(detail_str(&error, "id").as_deref(), Some("p"));
    }
    let zero = refused(after_start(valued(
        document(PLAIN, "p", 0.0, UPDATED_FIRST),
        b"v",
    )));
    assert_eq!(
        zero.message,
        "A document's revision is a whole number from 1 to 4294967295; 0 is not."
    );
}

#[tokio::test]
async fn an_entry_sequence_is_a_whole_number_from_one() {
    let error = refused_on_a_store(after_start(vec![
        head(STREAM, 1.0),
        entry(STREAM, 0.0, &created(1)),
        chunk(b"e"),
    ]))
    .await;

    assert_eq!(error.code, "invalid_input");
    assert_eq!(detail_str(&error, "stream").as_deref(), Some(STREAM));
    assert_eq!(detail_num(&error, "sequence"), Some(0.0));
    assert_eq!(
        error.message,
        "An entry's sequence is a whole number from 1 to 4294967295; 0 is not."
    );
}

#[tokio::test]
async fn heads_and_marks_hold_whole_numbers_from_zero() {
    let calls = [
        vec![head(STREAM, -1.0)],
        vec![head(STREAM, 2.5)],
        vec![truncation(STREAM, 0.5, 1.0)],
        vec![truncation(STREAM, 0.0, -1.0)],
    ];
    for rest in calls {
        let error = refused_on_a_store(after_start(rest)).await;

        assert_eq!(error.code, "invalid_input");
        assert_eq!(detail_str(&error, "stream").as_deref(), Some(STREAM));
    }
}

#[tokio::test]
async fn a_mark_after_its_at_sequence_is_refused() {
    let error = refused_on_a_store(after_start(vec![truncation(STREAM, 3.0, 1.0)])).await;

    assert_eq!(error.code, "invalid_input");
    assert_eq!(detail_str(&error, "stream").as_deref(), Some(STREAM));
    assert_eq!(detail_num(&error, "afterSequence"), Some(3.0));
    assert_eq!(detail_num(&error, "atSequence"), Some(1.0));
    assert_eq!(
        error.message,
        "A truncation's afterSequence 3 is above its atSequence 1."
    );
}

#[tokio::test]
async fn a_second_mark_of_one_stream_in_a_call_is_refused() {
    let error = refused_on_a_store(after_start(vec![
        head(STREAM, 5.0),
        truncation(STREAM, 1.0, 2.0),
        truncation(STREAM, 3.0, 5.0),
    ]))
    .await;

    assert_eq!(error.code, "invalid_input");
    assert_eq!(detail_str(&error, "stream").as_deref(), Some(STREAM));
    assert_eq!(
        error.message,
        "An Import holds at most one truncation of a stream; send the next one in another call."
    );
    let other = after_start(vec![
        head(STREAM, 5.0),
        truncation(STREAM, 1.0, 2.0),
        head("a.log/y", 5.0),
        truncation("a.log/y", 3.0, 5.0),
    ]);
    assert!(checked(other).is_ok());
}

#[tokio::test]
async fn a_malformed_blob_hash_is_refused() {
    let hash = "sha256:ABC";

    let error = refused_on_a_store(after_start(valued(blob(hash), b"bytes"))).await;

    assert_eq!(error.code, "invalid_input");
    assert_eq!(detail_str(&error, "hash").as_deref(), Some(hash));
    assert_eq!(
        error.message,
        "A blob hash is sha256: and 64 lowercase hex digits; \"sha256:ABC\" is not."
    );
}

#[tokio::test]
async fn a_blob_whose_bytes_hash_elsewhere_is_refused_at_the_end() {
    let hash = sha256(b"other bytes");
    let mut import = Import::new();
    for request in after_start(valued(blob(&hash), b"bytes")) {
        import.push(request).expect("each item is valid alone");
    }

    let error = import.finish().expect_err("the call is refused");

    assert_eq!(error.code, "invalid_input");
    assert_eq!(detail_str(&error, "hash").as_deref(), Some(hash.as_str()));
    assert_eq!(
        error.message,
        format!("The blob's bytes do not hash to {hash}.")
    );
    let on_a_store = refused_on_a_store(after_start(valued(blob(&hash), b"bytes"))).await;
    assert_eq!(on_a_store, error);
}

/// `count` plain documents of one byte each, after `start`.
fn documents(count: usize) -> Vec<ImportRequest> {
    after_start(
        (0..count)
            .flat_map(|n| valued(document(PLAIN, &format!("p{n}"), 1.0, UPDATED_FIRST), b"v"))
            .collect(),
    )
}

#[tokio::test]
async fn the_ten_thousand_and_first_record_passes_the_batch() {
    assert!(checked(documents(ITEMS)).is_ok());

    let error = refused_on_a_store(documents(ITEMS + 1)).await;

    assert_eq!(error.code, "limit_exceeded");
    assert_eq!(detail_str(&error, "limit").as_deref(), Some("batch"));
    assert_eq!(error.message, "A batch holds at most 10000 items.");
}

#[tokio::test]
async fn a_document_over_sixteen_mib_is_refused() {
    let value = vec![b'd'; DOCUMENT_BYTES + 1];

    let error = refused_on_a_store(after_start(valued(
        document(PLAIN, "big", 1.0, UPDATED_FIRST),
        &value,
    )))
    .await;

    assert_eq!(error.code, "limit_exceeded");
    assert_eq!(detail_str(&error, "limit").as_deref(), Some("document"));
    assert_eq!(detail_str(&error, "type").as_deref(), Some(PLAIN));
    assert_eq!(detail_str(&error, "id").as_deref(), Some("big"));
    let at_the_limit = after_start(valued(
        document(PLAIN, "big", 1.0, UPDATED_FIRST),
        &value[..DOCUMENT_BYTES],
    ));
    assert!(checked(at_the_limit).is_ok());
}

#[tokio::test]
async fn an_entry_over_three_mib_is_refused() {
    let value = vec![b'e'; APPEND_BYTES + 1];

    let error =
        refused_on_a_store(after_start(valued(entry(STREAM, 1.0, &created(1)), &value))).await;

    assert_eq!(error.code, "limit_exceeded");
    assert_eq!(detail_str(&error, "limit").as_deref(), Some("append"));
    assert_eq!(detail_str(&error, "stream").as_deref(), Some(STREAM));
    assert_eq!(detail_num(&error, "sequence"), Some(1.0));
}

#[tokio::test]
async fn an_entry_with_no_chunk_is_refused() {
    let at_the_end = refused_on_a_store(after_start(vec![
        head(STREAM, 2.0),
        entry(STREAM, 1.0, &created(1)),
    ]))
    .await;
    let before_the_next = refused_on_a_store(after_start(vec![
        head(STREAM, 2.0),
        entry(STREAM, 1.0, &created(1)),
        entry(STREAM, 2.0, &created(2)),
        chunk(b"e"),
    ]))
    .await;

    for error in [at_the_end, before_the_next] {
        assert_eq!(error.code, "invalid_input");
        assert_eq!(detail_str(&error, "stream").as_deref(), Some(STREAM));
        assert_eq!(detail_num(&error, "sequence"), Some(1.0));
    }
}
