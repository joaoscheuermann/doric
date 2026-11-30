//! S87a: the index keys of imported documents and their unique values (I2).

use super::*;
use crate::{
    commit::{self, Batch, Clock},
    query,
    v2::{CommitRequest, DocumentKey, QueryRequest, StorageQuery, commit_request, query_response},
};

/// The ids a `Query` by `a` of `byTag` equal to `tag` finds, in page order.
async fn by_tag(engine: &SqliteEngine, tag: &str) -> Vec<String> {
    let request = QueryRequest {
        storage_query: Some(StorageQuery {
            r#type: NOTE.to_owned(),
            index: "byTag".to_owned(),
            equals: vec![Value {
                kind: Some(Kind::StringValue(tag.to_owned())),
            }],
            limit: 100,
            ..StorageQuery::default()
        }),
    };
    let plan = query::check("a", &request).expect("the query is valid");
    engine
        .read(move |txn| {
            let mut ids = Vec::new();
            query::page(txn, "a", &plan, &mut |response| {
                if let Some(query_response::Item::Document(document)) = response.item {
                    ids.push(document.id);
                }
                ControlFlow::Continue(())
            })?;
            Ok(ids)
        })
        .await
        .expect("the query succeeds")
}

/// Commits, as `a`, the note `id` with `value`.
async fn commit_note(engine: &SqliteEngine, id: &str, value: &[u8]) {
    let mut batch = Batch::new("a");
    for item in [
        commit_request::Item::Put(DocumentKey {
            r#type: NOTE.to_owned(),
            id: id.to_owned(),
        }),
        commit_request::Item::Chunk(value.to_vec()),
    ] {
        batch
            .push(CommitRequest { item: Some(item) })
            .expect("the put is valid");
    }
    commit::apply(
        engine,
        &Clock::default(),
        &Pools::default(),
        &crate::watch::Watchers::default(),
        batch.finish().expect("the batch is valid"),
    )
    .await
    .expect("the put commits");
}

#[tokio::test]
async fn imported_documents_are_found_by_their_index_as_committed_ones_are() {
    let (_dir, engine) = documents_store().await;
    commit_note(&engine, "c", &note("Committed", "red")).await;
    let mut requests = vec![start("a", Vec::new())];
    requests.extend(valued(
        document(NOTE, "i1", 2.0, UPDATED_FIRST),
        &note("One", "red"),
    ));
    requests.extend(valued(
        document(NOTE, "i2", 3.0, UPDATED_FIRST),
        &note("Two", "red"),
    ));
    requests.extend(valued(
        document(NOTE, "i3", 1.0, UPDATED_FIRST),
        &note("Three", "blue"),
    ));

    import(&engine, requests).await.expect("the call imports");

    assert_eq!(by_tag(&engine, "red").await, vec!["c", "i1", "i2"]);
    assert_eq!(by_tag(&engine, "blue").await, vec!["i3"]);
}

#[tokio::test]
async fn a_unique_value_held_twice_is_a_conflict_naming_the_second_and_writes_nothing() {
    let (_dir, engine) = documents_store().await;
    let before = all_keys(&engine).await;
    let mut requests = vec![start("a", Vec::new())];
    requests.extend(valued(
        document(NOTE, "first", 1.0, UPDATED_FIRST),
        &note("Same", "x"),
    ));
    requests.extend(valued(
        document(NOTE, "second", 1.0, UPDATED_FIRST),
        &note("Same", "y"),
    ));

    let error = import(&engine, requests)
        .await
        .expect_err("the call is refused");

    assert_eq!(error.code, "unique_conflict");
    assert_eq!(detail_str(&error, "type").as_deref(), Some(NOTE));
    assert_eq!(detail_str(&error, "index").as_deref(), Some("byTitle"));
    assert_eq!(detail_str(&error, "id").as_deref(), Some("second"));
    assert_eq!(all_keys(&engine).await, before);
}
