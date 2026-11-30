//! S88a: `Check` on a store written only through `Commit`, `Import`,
//! `PutBlob` and `Register` (C1), with a set of 2 MiB (C9), and the order and
//! end of its parts (C10); in [`damage`], each broken invariant (C2–C8).

mod damage;

use std::collections::BTreeMap;

use super::{schemas::padded_set, *};
use crate::{
    admin::check::{Problem, check},
    commit::{self, Batch, Clock},
    register::{self, Registrations},
    testing::{PAIR, caller, pair, storage_set},
    v2::{
        CheckCount, CheckResponse, CheckViolation, CommitRequest, DocumentKey,
        check_response::Part, commit_request,
    },
    watch::Watchers,
};

/// Every part `Check` emits on `engine`, in order, and the outcome.
async fn checked_parts(engine: &SqliteEngine) -> Vec<Part> {
    engine
        .read(|txn| {
            let mut parts = Vec::new();
            check(txn, &mut |response: CheckResponse| {
                parts.push(response.part.expect("a part"));
                ControlFlow::Continue(())
            })?;
            Ok(parts)
        })
        .await
        .expect("the check succeeds")
}

/// The violations of `parts`, each as its problem, prefix and key.
pub(super) fn violations(parts: &[Part]) -> Vec<(String, String, Vec<u8>)> {
    parts
        .iter()
        .filter_map(|part| match part {
            Part::Violation(CheckViolation {
                problem,
                prefix,
                key,
                ..
            }) => Some((problem.clone(), prefix.clone(), key.clone())),
            Part::Count(_) => None,
        })
        .collect()
}

/// The counts of `parts`, in order.
fn counts(parts: &[Part]) -> Vec<CheckCount> {
    parts
        .iter()
        .filter_map(|part| match part {
            Part::Count(count) => Some(count.clone()),
            Part::Violation(_) => None,
        })
        .collect()
}

/// The violations `Check` answers on `engine`.
pub(super) async fn found(engine: &SqliteEngine) -> Vec<(String, String, Vec<u8>)> {
    violations(&checked_parts(engine).await)
}

/// One violation of `problem` at `key` under `prefix`.
pub(super) fn violation(problem: &str, prefix: &str, key: Vec<u8>) -> (String, String, Vec<u8>) {
    (problem.to_owned(), prefix.to_owned(), key)
}

/// A store of three prefixes, written only through the platform's paths:
/// [`full_store`] (`Import` under `a`), then a `Commit` of a [`PAIR`] under
/// `a`, a `Register` and a `PutBlob` of two chunks under `b`, and a KV put of
/// one key under `doric/`.
async fn written_store() -> (TempDir, SqliteEngine) {
    let (dir, engine) = full_store().await;
    let mut batch = Batch::new("a");
    batch
        .push(CommitRequest {
            item: Some(commit_request::Item::Put(DocumentKey {
                r#type: PAIR.to_owned(),
                id: "p1".to_owned(),
            })),
        })
        .expect("a put");
    batch
        .push(CommitRequest {
            item: Some(commit_request::Item::Chunk(pair("Pair", "blue", "body"))),
        })
        .expect("its value");
    let items = batch.finish().expect("a valid commit");
    commit::apply(
        &engine,
        &Clock::default(),
        &Pools::default(),
        &Watchers::default(),
        items,
    )
    .await
    .expect("the commit applies");
    let set = storage_set(
        "message Thing {\n\
           option (doric.platform.v1.storage_type) = { type: \"b.thing/v1\" };\n\
           string name = 1;\n\
         }",
    );
    let registration = register::prepare(&caller("b", 1), set).expect("a valid set");
    Registrations::default()
        .apply(&engine, registration)
        .await
        .expect("b registers");
    let mut upload = blobs::Upload::new();
    let value = bytes(1_500_000);
    for part in value.chunks(750_000) {
        upload.push(part.to_vec()).expect("a chunk");
    }
    blobs::put(&engine, "b", upload).await.expect("the blob");
    put_raw(&engine, b"doric/marker".to_vec(), b"any bytes".to_vec()).await;
    (dir, engine)
}

/// The number of stored keys per prefix, by a KV range.
async fn keys_per_prefix(engine: &SqliteEngine) -> BTreeMap<String, u32> {
    let mut keys = BTreeMap::new();
    for key in all_keys(engine).await {
        let slash = key.iter().position(|&byte| byte == b'/').expect("a slash");
        let prefix = String::from_utf8(key[..slash].to_vec()).expect("a UTF-8 prefix");
        *keys.entry(prefix).or_insert(0) += 1;
    }
    keys
}

#[tokio::test]
async fn a_store_written_through_the_platform_has_no_violation_and_its_counts() {
    let (_dir, engine) = written_store().await;
    let keys = keys_per_prefix(&engine).await;

    let parts = checked_parts(&engine).await;

    assert_eq!(violations(&parts), Vec::new());
    assert_eq!(
        counts(&parts),
        vec![
            CheckCount {
                prefix: "a".to_owned(),
                keys: keys["a"],
                documents: 3,
                entries: 3,
                blobs: 1,
            },
            CheckCount {
                prefix: "b".to_owned(),
                keys: keys["b"],
                documents: 0,
                entries: 0,
                blobs: 1,
            },
            CheckCount {
                prefix: "doric".to_owned(),
                keys: keys["doric"],
                documents: 0,
                entries: 0,
                blobs: 0,
            },
        ]
    );
}

#[tokio::test]
async fn a_set_of_two_mib_is_no_schema_missing() {
    let (_dir, engine) = open_temp();
    import(&engine, vec![start("a", padded_set(2_097_152))])
        .await
        .expect("the set imports");

    assert_eq!(found(&engine).await, Vec::new());
}

#[tokio::test]
async fn every_violation_comes_before_every_count() {
    let (_dir, engine) = full_store().await;
    put_raw(&engine, b"x".to_vec(), b"v".to_vec()).await;
    put_raw(&engine, b"z/\xFE".to_vec(), b"v".to_vec()).await;

    let parts = checked_parts(&engine).await;

    let first_count = parts
        .iter()
        .position(|part| matches!(part, Part::Count(_)))
        .expect("a count");
    assert_eq!(violations(&parts[..first_count]).len(), 2);
    assert!(
        parts[first_count..]
            .iter()
            .all(|part| matches!(part, Part::Count(_)))
    );
    assert_eq!(
        counts(&parts)
            .iter()
            .map(|count| count.prefix.as_str())
            .collect::<Vec<_>>(),
        vec!["", "a", "z"]
    );
}

#[tokio::test]
async fn a_check_whose_receiver_stops_ends_without_error() {
    let (_dir, engine) = full_store().await;
    put_raw(&engine, b"x".to_vec(), b"v".to_vec()).await;

    let emitted = engine
        .read(|txn| {
            let mut emitted = 0;
            check(txn, &mut |_| {
                emitted += 1;
                ControlFlow::Break(())
            })?;
            Ok(emitted)
        })
        .await;

    assert_eq!(emitted.expect("a stopped check is no error"), 1);
}

#[test]
fn the_problems_are_named_as_on_the_wire() {
    let names: Vec<&str> = [
        Problem::KeyUndecodable,
        Problem::WrongPrefix,
        Problem::ChunkMissing,
        Problem::ValueUndecodable,
        Problem::IndexMissing,
        Problem::IndexOrphan,
        Problem::StreamBehind,
        Problem::BlobMismatch,
        Problem::SchemaMissing,
    ]
    .into_iter()
    .map(Problem::name)
    .collect();

    assert_eq!(
        names,
        vec![
            "key_undecodable",
            "wrong_prefix",
            "chunk_missing",
            "value_undecodable",
            "index_missing",
            "index_orphan",
            "stream_behind",
            "blob_mismatch",
            "schema_missing",
        ]
    );
}
