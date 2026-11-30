//! S88a: a store opened by [`open_read_only`]: its refusals before any file
//! is touched (E-RO1, E-RO2), its reads beside a writer (E-RO3) and after the
//! writer's clean close (E-RO5), and its writes refused (E-RO4).

use super::*;

/// The message of every write to a read-only store.
const READ_ONLY: &str = "The store is read-only.";

/// The value `store` holds under `key`, or `None`.
async fn value(store: &SqliteEngine, key: &[u8]) -> Option<Vec<u8>> {
    let mut answers = collect(store.get(vec![key.to_vec()])).await;
    assert_eq!(answers.len(), 1);
    answers.remove(0).expect("the get succeeds").value
}

/// Every key and value of `store`, in key order.
async fn every_key(store: &SqliteEngine) -> Vec<(Vec<u8>, Vec<u8>)> {
    store
        .read(|txn| {
            let mut found = Vec::new();
            let range = KeyRange {
                start: Vec::new(),
                end: vec![0xFF],
                ..KeyRange::default()
            };
            txn.range(&range, &mut |entry: Entry<'_>| {
                found.push((entry.key.to_vec(), entry.value.to_vec()));
                ControlFlow::Continue(())
            })?;
            Ok(found)
        })
        .await
        .expect("the read succeeds")
}

/// The names of the entries of `dir`, sorted.
fn files(dir: &std::path::Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .expect("read the directory")
        .map(|entry| {
            entry
                .expect("an entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    names.sort();
    names
}

#[test]
fn the_refusal_of_a_write_is_unavailable_with_no_details() {
    let error = read_only_error();

    assert_eq!(
        (error.code.as_str(), error.message.as_str()),
        ("unavailable", READ_ONLY)
    );
    assert!(error.details.is_none());
}

#[test]
fn a_missing_directory_or_file_is_storage_path_missing_and_nothing_is_created() {
    let missing = TempDir::missing();
    let empty = TempDir::new();
    let file = empty.path().join(FILE);

    let no_dir = open_read_only(missing.path())
        .err()
        .expect("a missing directory fails");
    let no_file = open_read_only(empty.path())
        .err()
        .expect("a missing file fails");

    assert_eq!(no_dir.code, "storage_path_missing");
    assert_eq!(
        detail_str(&no_dir, "path"),
        Some(missing.path().to_string_lossy().into_owned())
    );
    assert!(!missing.path().exists());
    assert_eq!(no_file.code, "storage_path_missing");
    assert_eq!(
        detail_str(&no_file, "path"),
        Some(file.to_string_lossy().into_owned())
    );
    assert!(files(empty.path()).is_empty(), "{:?}", files(empty.path()));
}

#[test]
fn a_file_of_format_zero_is_storage_format_unsupported() {
    let dir = TempDir::new();
    let connection = Connection::open(dir.path().join(FILE)).expect("create a plain file");
    connection
        .execute_batch("CREATE TABLE other (x INTEGER);")
        .expect("a table");
    drop(connection);

    let error = open_read_only(dir.path())
        .err()
        .expect("a file of format 0 fails");

    assert_eq!(error.code, "storage_format_unsupported");
    assert_eq!(detail_num(&error, "userVersion"), Some(0.0));
}

#[tokio::test]
async fn a_read_only_store_reads_what_a_writer_beside_it_commits() {
    let (dir, store) = open_temp();
    store
        .commit(vec![put(b"a/k", b"first")])
        .await
        .expect("the first commit");

    let reader = open_read_only(dir.path()).expect("open read-only beside the writer");
    let before = value(&reader, b"a/k").await;
    store
        .commit(vec![put(b"a/k", b"second"), put(b"a/l", b"new")])
        .await
        .expect("the second commit");
    let after = (value(&reader, b"a/k").await, value(&reader, b"a/l").await);
    reader.close().await;
    store.close().await;

    assert_eq!(before, Some(b"first".to_vec()));
    assert_eq!(after, (Some(b"second".to_vec()), Some(b"new".to_vec())));
}

#[tokio::test]
async fn every_write_of_a_read_only_store_is_refused_and_changes_nothing() {
    let (dir, store) = open_temp();
    store
        .commit(vec![put(b"a/k", b"v")])
        .await
        .expect("a commit");
    let before = every_key(&store).await;

    let reader = open_read_only(dir.path()).expect("open read-only");
    let committed = reader.commit(vec![put(b"a/x", b"w")]).await;
    let written = reader.write(|txn| txn.put(b"a/y", b"w")).await;
    let flags = (reader.read_only(), store.read_only());
    reader.close().await;

    for error in [
        committed.expect_err("the commit is refused"),
        written.expect_err("the write is refused"),
    ] {
        assert_eq!(
            (error.code.as_str(), error.message.as_str()),
            ("unavailable", READ_ONLY)
        );
    }
    assert_eq!(flags, (true, false));
    assert_eq!(every_key(&store).await, before);
    let next = store.commit(vec![put(b"a/z", b"v")]).await;
    assert_eq!(next.expect("the writer still commits"), 2.0);
    store.close().await;
}

#[tokio::test]
async fn a_read_only_store_reads_every_key_after_the_writer_closed() {
    let (dir, store) = open_temp();
    store
        .commit(vec![put(b"a/k", b"v"), put(b"b/k", b"w")])
        .await
        .expect("a commit");
    let written = every_key(&store).await;
    store.close().await;
    let wal = dir.path().join(format!("{FILE}-wal"));
    assert!(std::fs::metadata(&wal).map_or(true, |wal| wal.len() == 0));

    let reader = open_read_only(dir.path()).expect("open read-only after a clean close");
    let read = every_key(&reader).await;
    reader.close().await;

    assert_eq!(read, written);
    assert_eq!(read.len(), 2);
}
