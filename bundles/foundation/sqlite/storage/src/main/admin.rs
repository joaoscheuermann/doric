//! The [`Engine`]'s `storage/v2` `Import`, `Inspect` and `Check`, which only
//! the caller `doric` reaches ([`admin::platform_only`]).

use doric_bundle::{Call, ContractError, Requests};
use doric_storage::{
    admin::{
        self, check,
        import::{self, Import},
        inspect,
    },
    v2::{
        CheckRequest, CheckResponse, ImportRequest, ImportResponse, InspectRequest, InspectResponse,
    },
};
use tokio_stream::{StreamExt, wrappers::ReceiverStream};

use crate::{Engine, kv};

impl Engine {
    /// Serves `storage/v2`'s `Import`: [`admin::platform_only`] before any
    /// item is read, then [`Import::push`] per item, then a cancellation
    /// check as in `commit_documents`, [`Import::finish`], [`Engine::store`]
    /// and [`admin::import::apply`].
    ///
    /// # Errors
    ///
    /// The first refusal, or an `Err` item, answers at once, and nothing is
    /// written. Then `cancelled`, `unavailable` before activation, and the
    /// errors of `apply`. A cancelled call writes nothing unless the writer
    /// has already begun its transaction.
    pub(super) async fn import_records(
        &self,
        call: Call,
        mut requests: Requests<ImportRequest>,
    ) -> Result<ImportResponse, ContractError> {
        admin::platform_only(&call.caller)?;
        let mut import = Import::new();
        while let Some(request) = requests.next().await {
            import.push(request?)?;
        }
        // A cancelled call ends its stream early: what arrived is not the
        // whole import.
        if call.cancelled.is_cancelled() {
            return Err(kv::cancelled());
        }
        let imported = import.finish()?;
        let store = self.store()?;

        tokio::select! {
            biased;
            () = call.cancelled.cancelled() => Err(kv::cancelled()),
            response = import::apply(store, &self.pools, imported) => response,
        }
    }

    /// Serves `storage/v2`'s `Inspect`: [`admin::platform_only`],
    /// [`inspect::check`] and [`Engine::store`], then
    /// [`inspect::inspect`] in one read transaction in a spawned task
    /// (`stream_read`), whose parts it streams.
    ///
    /// # Errors
    ///
    /// The stream's one item is the first refusal of the three, and no
    /// connection is touched; otherwise its last item is the error of the
    /// read, after the parts already emitted.
    pub(super) fn inspect(
        &self,
        call: Call,
        request: InspectRequest,
    ) -> ReceiverStream<Result<InspectResponse, ContractError>> {
        let checked = admin::platform_only(&call.caller).and_then(|()| {
            let scope = inspect::check(&request)?;
            self.store()?;
            Ok(scope)
        });
        let scope = match checked {
            Ok(scope) => scope,
            Err(error) => return kv::refused(error),
        };
        self.stream_read(move |txn, emit| inspect::inspect(txn, &scope, emit))
    }

    /// Serves `storage/v2`'s `Check`: [`admin::platform_only`] and
    /// [`Engine::store`], then [`check::check`] in one read transaction in a
    /// spawned task (`stream_read`), whose parts it streams. It serves a
    /// read-only store too.
    ///
    /// # Errors
    ///
    /// The stream's one item is the first refusal of the two (`not_owner`
    /// with [`admin::PLATFORM_ONLY`], then `unavailable` before
    /// activation), and no connection is touched. Otherwise its last item is
    /// the error of the read, after the parts already emitted.
    pub(super) fn check_store(
        &self,
        call: Call,
        request: CheckRequest,
    ) -> ReceiverStream<Result<CheckResponse, ContractError>> {
        let CheckRequest {} = request;
        if let Err(error) =
            admin::platform_only(&call.caller).and_then(|()| self.store().map(|_| ()))
        {
            return kv::refused(error);
        }
        self.stream_read(check::check)
    }
}
