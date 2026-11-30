//! S88a: `DORIC_SQLITE_READ_ONLY` (B-RO1), a read-only store's writes and
//! reads (B-RO2), its activation without a file (B-RO3), and `Check`'s caller.

use super::*;

/// The refusal of every write to a read-only store.
const READ_ONLY: &str = "The store is read-only.";

#[test]
fn only_exactly_one_asks_for_a_read_only_store() {
    for value in [
        None,
        Some(""),
        Some("0"),
        Some("true"),
        Some("1 "),
        Some("yes"),
    ] {
        assert!(!read_only(value.map(OsString::from)), "{value:?}");
    }
    assert!(read_only(Some(OsString::from("1"))));
}

/// The fixture's `a.note/v1` value with `slug`.
fn slug(text: &str) -> Vec<u8> {
    let length = u8::try_from(text.len()).expect("a short slug");
    [&[0x0A, length][..], text.as_bytes()].concat()
}

/// A directory whose store holds [`valid_set`], registered by `a`, and the
/// document `a.note/v1` `n`, closed again.
async fn written_dir() -> TempDir {
    let dir = TempDir::new();
    let store = doric_sqlite::open(dir.path()).expect("open the store");
    let registration = register::prepare(&caller("a", 1), valid_set()).expect("a valid set");
    Registrations::default()
        .apply(&store, registration)
        .await
        .expect("the set registers");
    let mut batch = Batch::new("a");
    for item in [
        doric_storage::v2::commit_request::Item::Put(doric_storage::v2::DocumentKey {
            r#type: "a.note/v1".to_owned(),
            id: "n".to_owned(),
        }),
        doric_storage::v2::commit_request::Item::Chunk(slug("first")),
    ] {
        batch
            .push(CommitRequest { item: Some(item) })
            .expect("a valid item");
    }
    commit::apply(
        &store,
        &commit::Clock::default(),
        &Pools::default(),
        &Watchers::default(),
        batch.finish().expect("a valid commit"),
    )
    .await
    .expect("the document commits");
    store.close().await;
    dir
}

/// Every key and value of `store`.
async fn every_key(store: &SqliteEngine) -> Vec<(Vec<u8>, Vec<u8>)> {
    store
        .read(|txn| {
            let mut found = Vec::new();
            let range = doric_sqlite::KeyRange {
                start: Vec::new(),
                end: vec![0xFF],
                ..doric_sqlite::KeyRange::default()
            };
            txn.range(&range, &mut |entry| {
                found.push((entry.key.to_vec(), entry.value.to_vec()));
                std::ops::ControlFlow::Continue(())
            })?;
            Ok(found)
        })
        .await
        .expect("the read succeeds")
}

fn assert_read_only<T: std::fmt::Debug>(what: &str, result: Result<T, ContractError>) {
    let error = result.expect_err(what);
    assert_eq!(
        (error.code.as_str(), error.message.as_str()),
        ("unavailable", READ_ONLY),
        "{what}"
    );
}

#[tokio::test]
async fn a_read_only_engine_refuses_every_write_and_serves_its_reads() {
    let dir = written_dir().await;
    let engine = Engine::default();
    engine
        .activate_from(Some(dir.path().into()), true)
        .await
        .expect("the read-only activation succeeds");
    let store = engine.store().expect("the store is set");
    let before = every_key(store).await;

    assert_read_only(
        "Register of the stored set",
        engine.register(call_from("a"), request(valid_set())).await,
    );
    let other = storage_set(
        "message Other {\n\
           option (doric.platform.v1.storage_type) = { type: \"a.other/v1\" };\n\
           string name = 1;\n\
         }",
    );
    assert_read_only(
        "Register of another set",
        engine.register(call_from("a"), request(other)).await,
    );
    let mut batch = Batch::new("a");
    batch
        .push(CommitRequest {
            item: Some(doric_storage::v2::commit_request::Item::Delete(
                doric_storage::v2::DocumentKey {
                    r#type: "a.note/v1".to_owned(),
                    id: "n".to_owned(),
                },
            )),
        })
        .expect("a valid delete");
    assert_read_only(
        "storage/v2 Commit",
        commit::apply(
            store,
            &engine.clock,
            &engine.pools,
            &engine.watchers,
            batch.finish().expect("a valid commit"),
        )
        .await,
    );
    let mut import = doric_storage::admin::import::Import::new();
    for item in [
        doric_storage::v2::import_request::Item::Start(doric_storage::v2::ImportStart {
            owner: "a".to_owned(),
            descriptor_set: Vec::new(),
        }),
        doric_storage::v2::import_request::Item::Document(doric_storage::v2::ImportDocument {
            r#type: "a.note/v1".to_owned(),
            id: "m".to_owned(),
            revision: 1.0,
            updated_at: "2024-03-01T10:00:00.000Z".to_owned(),
        }),
        doric_storage::v2::import_request::Item::Chunk(slug("second")),
    ] {
        import
            .push(doric_storage::v2::ImportRequest { item: Some(item) })
            .expect("a valid import item");
    }
    assert_read_only(
        "Import",
        doric_storage::admin::import::apply(
            store,
            &engine.pools,
            import.finish().expect("a valid import"),
        )
        .await,
    );
    assert_read_only(
        "PutBlob",
        engine.put_blob(call_from("a"), blob_chunks()).await,
    );
    assert_read_only(
        "DeleteBlob",
        engine
            .delete_blob(
                call_from("a"),
                DeleteBlobRequest {
                    hash: UNKNOWN_HASH.to_owned(),
                },
            )
            .await,
    );
    assert_read_only(
        "storage.kv/v1 Commit",
        store
            .commit(vec![doric_sqlite::limits::Item::Put {
                key: b"doric/x".to_vec(),
                value: b"v".to_vec(),
            }])
            .await,
    );

    let got: Vec<_> = engine
        .get_document(
            call_from("a"),
            GetRequest {
                r#type: "a.note/v1".to_owned(),
                id: "n".to_owned(),
            },
        )
        .collect()
        .await;
    assert!(!got.is_empty());
    assert!(got.iter().all(Result::is_ok), "{got:?}");
    let ranged: Vec<_> = engine
        .range(
            call_from("doric"),
            doric_sqlite::kv::RangeRequest {
                start: b"a/".to_vec(),
                end: b"a0".to_vec(),
                limit: 100,
                ..doric_sqlite::kv::RangeRequest::default()
            },
        )
        .collect()
        .await;
    assert_eq!(
        ranged.len(),
        before
            .iter()
            .filter(|(key, _)| key.starts_with(b"a/"))
            .count()
    );
    assert!(ranged.iter().all(Result::is_ok), "{ranged:?}");
    assert_eq!(every_key(store).await, before);
    engine.stop().await;
}

#[tokio::test]
async fn a_read_only_store_refuses_a_delete_blob_of_a_malformed_hash() {
    let dir = written_dir().await;
    let engine = Engine::default();
    engine
        .activate_from(Some(dir.path().into()), true)
        .await
        .expect("the read-only activation succeeds");

    let hashes = ["", "sha256:", "sha256:XYZ", "md5:0000"];
    let mut answers = Vec::new();
    for hash in hashes {
        let result = engine
            .delete_blob(
                call_from("a"),
                DeleteBlobRequest {
                    hash: hash.to_owned(),
                },
            )
            .await;
        answers.push((hash, result.map_err(|error| (error.code, error.message))));
    }
    engine.stop().await;

    let refused = Err(("unavailable".to_owned(), READ_ONLY.to_owned()));
    assert_eq!(
        answers,
        hashes
            .into_iter()
            .map(|hash| (hash, refused.clone()))
            .collect::<Vec<_>>()
    );
}

/// A directory whose store holds the documents fixture's set
/// ([`crate::testing::documents_set`] with `NOTE_INDEXES`), registered by
/// `a`, closed again.
async fn documents_dir() -> TempDir {
    let dir = TempDir::new();
    let store = doric_sqlite::open(dir.path()).expect("open the store");
    crate::testing::register_documents(
        &store,
        crate::testing::documents_set(crate::testing::NOTE_INDEXES),
    )
    .await;
    store.close().await;
    dir
}

/// The commit of a put of `type_id` `id` with `value`, as one batch of `a`.
fn put_batch(type_id: &str, id: &str, value: Vec<u8>) -> doric_storage::commit::Items {
    let mut batch = Batch::new("a");
    for item in [
        doric_storage::v2::commit_request::Item::Put(doric_storage::v2::DocumentKey {
            r#type: type_id.to_owned(),
            id: id.to_owned(),
        }),
        doric_storage::v2::commit_request::Item::Chunk(value),
    ] {
        batch
            .push(CommitRequest { item: Some(item) })
            .expect("a valid item");
    }
    batch.finish().expect("a valid commit")
}

#[tokio::test]
async fn a_read_only_commit_is_refused_before_any_check_that_reads_the_store() {
    let dir = documents_dir().await;
    let engine = Engine::default();
    engine
        .activate_from(Some(dir.path().into()), true)
        .await
        .expect("the read-only activation succeeds");
    let store = engine.store().expect("the store is set");
    // `byTitle[title]` of a 2,100-byte title is over the 2,048 bytes of an
    // index key.
    let long_title = "t".repeat(2_100);
    let cases = [
        (
            "a type with no declaration",
            put_batch("a.ghost/v1", "g", crate::testing::note("x", "y")),
        ),
        (
            "a value that does not decode as its type",
            // Field 1 claims 5 bytes and holds 1.
            put_batch(crate::testing::NOTE, "n", vec![0x0A, 0x05, b'x']),
        ),
        (
            "an index key over its limit",
            put_batch(
                crate::testing::NOTE,
                "n",
                crate::testing::note(&long_title, "y"),
            ),
        ),
    ];

    let mut answers = Vec::new();
    for (what, items) in cases {
        let result =
            commit::apply(store, &engine.clock, &engine.pools, &engine.watchers, items).await;
        answers.push((what, result.map_err(|error| (error.code, error.message))));
    }
    engine.stop().await;

    let refused = Err(("unavailable".to_owned(), READ_ONLY.to_owned()));
    assert_eq!(
        answers,
        vec![
            ("a type with no declaration", refused.clone()),
            ("a value that does not decode as its type", refused.clone()),
            ("an index key over its limit", refused),
        ]
    );
}

#[tokio::test]
async fn a_read_only_activation_without_a_file_fails() {
    let dir = TempDir::new();
    let engine = Engine::default();

    let result = engine.activate_from(Some(dir.path().into()), true).await;

    assert_eq!(code_of(result), "storage_path_missing");
    assert_eq!(
        engine.store().err().map(|error| error.code).as_deref(),
        Some("unavailable")
    );
    assert_eq!(std::fs::read_dir(dir.path()).expect("the dir").count(), 0);
}

/// The items of the `Check` stream of `engine` from `caller`.
async fn check_items(
    engine: &Engine,
    caller: doric_bundle::Caller,
) -> Vec<Result<doric_storage::v2::CheckResponse, ContractError>> {
    let mut call = call_from("doric");
    call.caller = caller;
    engine
        .check_store(call, doric_storage::v2::CheckRequest {})
        .collect()
        .await
}

#[tokio::test]
async fn only_the_platform_checks_and_before_the_store() {
    let engine = Engine::default();

    for caller in [caller("core", 1), caller("core", 2), caller("a", 1)] {
        let items = check_items(&engine, caller).await;
        assert_eq!(items.len(), 1);
        assert_eq!(
            code_of(items.into_iter().next().expect("one item")),
            "not_owner"
        );
    }
    let items = check_items(&engine, caller("doric", 1)).await;
    assert_eq!(items.len(), 1);
    assert_eq!(
        code_of(items.into_iter().next().expect("one item")),
        "unavailable"
    );
}

#[tokio::test]
async fn the_platform_checks_a_read_only_store() {
    let dir = written_dir().await;
    let engine = Engine::default();
    engine
        .activate_from(Some(dir.path().into()), true)
        .await
        .expect("the read-only activation succeeds");
    let keys = every_key(engine.store().expect("the store is set"))
        .await
        .len();

    let items = check_items(&engine, caller("doric", 1)).await;
    engine.stop().await;

    let parts: Vec<_> = items
        .into_iter()
        .map(|item| item.expect("a part").part.expect("a part"))
        .collect();
    assert_eq!(
        parts,
        vec![doric_storage::v2::check_response::Part::Count(
            doric_storage::v2::CheckCount {
                prefix: "a".to_owned(),
                keys: u32::try_from(keys).expect("a few keys"),
                documents: 1,
                entries: 0,
                blobs: 0,
            }
        )]
    );
}
