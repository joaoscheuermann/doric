//! S88a: `Check` through the engine that serves the store, after that engine
//! has already decoded the schemas it checks.

use super::*;

/// The fixture's `a.note/v1` value with `slug`.
fn slug(text: &str) -> Vec<u8> {
    let length = u8::try_from(text.len()).expect("a short slug");
    [&[0x0A, length][..], text.as_bytes()].concat()
}

/// The violations, as `(problem, prefix, key)` sorted by key, and the counts
/// of the `Check` stream of `engine` from the platform.
async fn checked(engine: &Engine) -> (Vec<(String, String, Vec<u8>)>, usize) {
    let items: Vec<_> = engine
        .check_store(call_from("doric"), doric_storage::v2::CheckRequest {})
        .collect()
        .await;
    let mut violations = Vec::new();
    let mut counts = 0;
    for item in items {
        match item.expect("a part").part.expect("a part") {
            doric_storage::v2::check_response::Part::Violation(violation) => {
                violations.push((violation.problem, violation.prefix, violation.key));
            }
            doric_storage::v2::check_response::Part::Count(_) => counts += 1,
        }
    }
    violations.sort_by(|left, right| left.2.cmp(&right.2));
    (violations, counts)
}

#[tokio::test]
async fn check_sees_a_schema_damaged_after_the_engine_decoded_it() {
    let dir = TempDir::new();
    let engine = Engine::default();
    engine
        .activate_from(Some(dir.path().into()), false)
        .await
        .expect("the activation succeeds");
    engine
        .register(call_from("a"), request(valid_set()))
        .await
        .expect("the set registers");
    let store = engine.store().expect("the store is set");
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
        store,
        &engine.clock,
        &engine.pools,
        &engine.watchers,
        batch.finish().expect("a valid commit"),
    )
    .await
    .expect("the document commits");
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
    assert!(!got.is_empty() && got.iter().all(Result::is_ok), "{got:?}");
    assert_eq!(checked(&engine).await, (Vec::new(), 1), "a sound store");

    let declaration_key = layout::declaration("a", "a.note/v1");
    let read_key = declaration_key.clone();
    let stored = store
        .read(move |txn| txn.get(&read_key))
        .await
        .expect("the read succeeds")
        .expect("the declaration is stored");
    let declaration = layout::TypeDeclaration::decode(stored.0.as_slice()).expect("a declaration");
    store
        .commit(vec![doric_sqlite::limits::Item::Put {
            key: layout::schema("a", &declaration.schema),
            value: b"not a set".to_vec(),
        }])
        .await
        .expect("the damage is written");

    let mut expected = vec![
        (
            "value_undecodable".to_owned(),
            "a".to_owned(),
            layout::document("a", "a.note/v1", "n"),
        ),
        ("schema_missing".to_owned(), "a".to_owned(), declaration_key),
    ];
    expected.sort_by(|left, right| left.2.cmp(&right.2));
    assert_eq!(checked(&engine).await, (expected, 1));
    engine.stop().await;
}
