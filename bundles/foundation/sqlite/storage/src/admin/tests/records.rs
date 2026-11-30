//! S87a: a call's heads and entries (I4), truncation marks (I5) and the
//! caller (I6).

use super::*;
use crate::{
    admin::{PLATFORM_ONLY, platform_only},
    testing::{caller, detail_num},
};

/// `start` of `a` with no set, the head 3 of [`STREAM`] and its entries 1–3.
fn three_entries() -> Vec<ImportRequest> {
    let mut requests = vec![start("a", Vec::new()), head(STREAM, 3.0)];
    for sequence in 1..=3 {
        requests.extend(valued(
            entry(STREAM, f64::from(sequence), &created(sequence)),
            &event(sequence),
        ));
    }
    requests
}

#[tokio::test]
async fn an_entry_above_the_stored_head_is_refused_with_its_key() {
    let (_dir, engine) = open_temp();
    import(&engine, three_entries())
        .await
        .expect("the entries import");
    let mut requests = vec![start("a", Vec::new())];
    requests.extend(valued(entry(STREAM, 4.0, &created(4)), &event(4)));

    let error = import(&engine, requests)
        .await
        .expect_err("entry 4 is refused");

    assert_eq!(error.code, "invalid_input");
    assert_eq!(detail_str(&error, "stream").as_deref(), Some(STREAM));
    assert_eq!(detail_num(&error, "sequence"), Some(4.0));
    assert_eq!(detail_num(&error, "lastSequence"), Some(3.0));
    let (last, _, entries) = read(&engine, STREAM, 0.0).await;
    assert_eq!((last, entries.len()), (3.0, 3));
}

#[tokio::test]
async fn a_head_sent_before_its_entry_in_one_call_counts() {
    let (_dir, engine) = open_temp();
    import(&engine, three_entries())
        .await
        .expect("the entries import");
    let mut requests = vec![start("a", Vec::new()), head(STREAM, 5.0)];
    requests.extend(valued(entry(STREAM, 4.0, &created(4)), &event(4)));

    import(&engine, requests).await.expect("entry 4 imports");

    let (last, _, entries) = read(&engine, STREAM, 0.0).await;
    assert_eq!(last, 5.0);
    assert_eq!(
        entries.iter().map(|entry| entry.0).collect::<Vec<_>>(),
        vec![1.0, 2.0, 3.0, 4.0]
    );
    assert_eq!(entries[3].2, event(4));
}

#[tokio::test]
async fn marks_of_one_stream_in_two_calls_are_both_read() {
    let (_dir, engine) = open_temp();
    let first = vec![
        start("a", Vec::new()),
        head(STREAM, 5.0),
        truncation(STREAM, 1.0, 2.0),
    ];
    let second = vec![start("a", Vec::new()), truncation(STREAM, 3.0, 5.0)];

    import(&engine, first)
        .await
        .expect("the first mark imports");
    import(&engine, second)
        .await
        .expect("the second mark imports");

    assert_eq!(read(&engine, STREAM, 2.0).await.1, vec![(1.0, 2.0)]);
    assert_eq!(read(&engine, STREAM, 4.0).await.1, vec![(3.0, 5.0)]);
}

#[test]
fn only_the_platform_calls_import_inspect_and_check() {
    let error = platform_only(&caller("a", 1)).expect_err("a is refused");

    assert_eq!(error.code, "not_owner");
    assert_eq!(error.message, PLATFORM_ONLY);
    for generation in [1, 2] {
        let core = platform_only(&caller("core", generation)).expect_err("core is refused");
        assert_eq!(core.code, "not_owner", "core at generation {generation}");
    }
    assert_eq!(
        PLATFORM_ONLY,
        "Only the platform calls storage/v2's Import, Inspect and Check."
    );
    assert!(error.details.is_none());
    assert!(platform_only(&caller("doric", 1)).is_ok());
    assert!(platform_only(&caller("doric", 7)).is_ok());
}
