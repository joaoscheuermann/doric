# Doric host

The Doric host is the self-hosted backend that runs your agents. It gives each
**Project** its own sandbox (files, Git, terminal, web), runs every **Thread**
of that Project as an independent conversation, persists every prompt, event
and provider history in the `sqlite` engine's file, and exposes REST and Socket.IO so the
desktop app, scripts and other clients can drive it. Read this if you deploy
the host, integrate with its API, or change the kernel.

> **Branch `feat/grpc-processes`, from slice S62c3.** The host boots through
> the gRPC platform (`startHostPlatform` on `startPlatform`): every host part
> runs in its own process, and the host serves no Express app, no Socket.IO
> server and no desktop bridge. The sections below that describe the REST API,
> Socket.IO, the desktop bridge and kernel bundles describe the kernel path
> this branch replaces; [Startup and failures](#startup-and-failures) and
> [Shutdown](#shutdown) describe the platform boot. Slice S63b deleted the
> bridge (`src/lib/bridge/`) and `src/lib/socket-buffer.ts`; the sections that
> name them describe the removed kernel path. Slice S67 deleted the kernel
> itself (`packages/bundle/src/process/`, with `kernel.ts` and `partition.ts`),
> the loader's `activate.ts` and the in-process host `startHost`, so the
> sections below that name those files describe removed code. The public API is
> `doric.api.*` on the gateway
> ([grpc-processes.md](../../../docs/designs/grpc-processes.md)).

For the product overview and the quickest way to get everything running, start
with the [main README](../../../README.md).

## Contents

- [Concepts](#concepts)
- [Run the host](#run-the-host)
- [Configuration](#configuration)
- [How the host is built](#how-the-host-is-built)
- [Project and Thread lifecycle](#project-and-thread-lifecycle)
- [REST API](#rest-api)
- [Socket.IO](#socketio)
- [Docker deployment details](#docker-deployment-details)
- [Upgrading from 1.x](#upgrading-from-1x)
- [Provider kinds](#provider-kinds)
- [Persistence and security](#persistence-and-security)
- [Storage protection](#storage-protection)
- [Validation](#validation)

## Concepts

- A **Project** owns one environment: a sandbox lease, the workspace inside
  that sandbox, and a record of the configuration in force when it was created.
  The runtime keeps the lease in memory, not in the stored Project
  ([`domain/service.ts`](../../../bundles/runtime/runtime/src/host/domain/service.ts));
  the stored Project keeps the configuration as a snapshot that is never read
  for execution
  ([`store/projects.ts`](../../../bundles/runtime/runtime/src/host/store/projects.ts)).
  With the Docker provider the workspace is a durable volume named
  `doric-workspace-<projectId>`, so a reacquired sandbox returns to the same
  files; the id must match `^[A-Za-z0-9][A-Za-z0-9_.-]*$`
  ([`docker/src/host/sandbox.ts`](../../../bundles/sandboxes/docker/src/host/sandbox.ts),
  [`workspace.ts`](../../../packages/docker-sandbox/src/lib/workspace.ts)).
  The Firecracker provider keeps no durable workspace, so a reacquired microVM
  starts again from its image
  ([`firecracker/src/host/sandbox.ts`](../../../bundles/sandboxes/firecracker/src/host/sandbox.ts)).
- A **Thread** owns an independent conversation, a FIFO prompt queue, its own
  working directory and an ordered, durable event history. A Thread may have a
  parent, so agents can delegate work to child Threads you can open and
  inspect ([`contracts/model.ts`](../../../bundles/runtime/runtime/src/contracts/model.ts)).
- Root and child Threads of one Project share its sandbox, so its files and
  processes; they are not isolated from each other
  ([`domain/runner.ts`](../../../bundles/runtime/runtime/src/host/domain/runner.ts)).
- Threads have no count, concurrency or depth cap: different Threads run at the
  same time. A Thread the reader opens hangs from the Project or from a root
  Thread; an agent nests child Threads at any depth
  ([`domain/runner.ts`](../../../bundles/runtime/runtime/src/host/domain/runner.ts)).
- Sandboxes are bounded: each provider's pool holds at most 10 sandboxes, and
  an acquisition beyond that waits, in arrival order, for capacity
  ([`docker/src/host/sandbox.ts`](../../../bundles/sandboxes/docker/src/host/sandbox.ts),
  [`firecracker/src/host/sandbox.ts`](../../../bundles/sandboxes/firecracker/src/host/sandbox.ts),
  [`sandpool.ts`](../../../packages/sandpool/src/lib/sandpool.ts)).

How Projects and Threads behave across the bundles that implement them is
described in the feature doc
[Projects and Threads](../../../docs/features/projects-and-threads.md).

## Run the host

### With Docker Compose

[`compose.yaml`](compose.yaml) runs the host on the `sqlite` store in the
volume `doric-data`. The credential key, the only secret, lives only in
`app/backend/doric-host/.env`: copy [`.env.example`](.env.example) there and
fill in its empty values. The root [`.gitignore`](../../../.gitignore) ignores
that file, so it is never committed. Compose reads it only to fill in the
`${…}` substitutions of `compose.yaml`; it names no `env_file`, so a container
receives only the keys listed under its service's `environment:`. A
`DORIC_PORT`, `DORIC_LOG_FILE`, `DORIC_COMPOSITION`, `DORIC_BUNDLES_PATH` or
`DOCKER_HOST` set in `.env` therefore has no effect under Compose, and
`DORIC_SANDBOX_IMAGE`, `DORIC_SANDBOX_DOCKER_SOCKET`, `DORIC_SANDBOX_CPUS` and
`DORIC_SANDBOX_MEMORY_MIB` reach only the `docker` service. The image build
does not exclude the file:
[`.dockerignore`](../../../.dockerignore) excludes `.env` and `.env.*` only at
the repository root, and [`.Dockerfile`](.Dockerfile) copies `app/` whole, so an
image built while the file exists contains it.

`.env.example` holds these entries:

- `DORIC_CREDENTIAL_KEY`, empty: the key that encrypts stored credential
  secrets, from `openssl rand -base64 32`; keep it across restarts.
- `DORIC_SANDBOX_DOCKER_SOCKET=true`: shares the host's Docker socket with
  every Project sandbox; see [the sandbox image](#the-sandbox-image).

Build the sandbox image first (see [The sandbox image](#the-sandbox-image)),
then:

```sh
cp app/backend/doric-host/.env.example app/backend/doric-host/.env   # then edit it
docker build -f app/backend/doric-host/.sandbox.Dockerfile -t doric-sandbox:local app/backend/doric-host
cd app/backend/doric-host
docker compose --profile docker build
docker compose --profile docker up -d
```

Run from this directory, Compose reads `.env` on its own and names the project
`doric-sandbox`. From the repository root, `npm run doric:docker:build` runs the
same `up` with `--build`, `--env-file app/backend/doric-host/.env` and the
project name `doric` ([`package.json`](../../../package.json)). The project
name prefixes the volumes, so the two commands keep separate stores (and
separate `firecracker-state` and `firecracker-cache` volumes); use one of them
consistently.

Compose defines these services ([`compose.yaml`](compose.yaml)):

- `migrate`: a one-shot `node app/backend/doric-host/dist/storage-migrate.mjs init`,
  built from the `agent-runtime` target of [`.Dockerfile`](.Dockerfile), with
  the volume `doric-data` mounted at `/var/lib/doric/data` and
  `DORIC_STORAGE_PATH` set to it. It prepares the store once, exits 0 on a
  store it already prepared, and is never restarted.
- `docker`, profile `docker`: the host, built from the `docker-runtime`
  target, with `DORIC_SANDBOX_PROVIDER=docker`, the host network, the
  `NET_ADMIN` capability and the host's `/var/run/docker.sock`.
- `firecracker`, profile `firecracker`: the host, built from the final
  `runtime` target,
  with `DORIC_SANDBOX_PROVIDER=firecracker`, the host network, privileged
  mode, `/dev/kvm`, `/dev/net/tun`, the cgroup filesystem read-write and the
  volumes `firecracker-state` and `firecracker-cache`.

Either host service starts only after `migrate` has completed successfully.
Both bind `0.0.0.0`, mount `doric-data` read-write at `/var/lib/doric/data` and
set `DORIC_STORAGE_PATH` to it, so the `sqlite` bundle keeps its store at
`/var/lib/doric/data/doric.sqlite3`
([`sqlite`](../../../bundles/foundation/sqlite/README.md#the-file)), default `DORIC_SANDBOX_SSH` to `true`, and pass
`DORIC_CREDENTIAL_KEY` on. The `docker` service also passes
`DORIC_SANDBOX_IMAGE` (default `doric-sandbox:local`),
`DORIC_SANDBOX_DOCKER_SOCKET` (default `false`), `DORIC_SANDBOX_CPUS` and
`DORIC_SANDBOX_MEMORY_MIB` (empty keeps the provider's defaults); the
`firecracker` service sets none of them, so it runs `node:22-bookworm`
([Configuration](#configuration)).

Confirm the deploy from the host log (`Bundles loaded` reports the bundle, tool
and skill counts, then `Doric listening`) and from `GET /projects`.

### Natively

Point `DORIC_STORAGE_PATH` at an existing directory, prepare the store, and
serve the host:

```sh
export DORIC_STORAGE_PATH="$HOME/.doric/data"
mkdir -p "$DORIC_STORAGE_PATH"
npx nx run doric-host:migrate
npx nx serve doric-host
```

The targets are defined in [`project.json`](project.json):

- `build` compiles `src/` into `dist/`, after `build-bundles` and the build of
  every project it depends on.
- `build-bundles` builds every Nx project tagged `type:bundle`, then stages
  every bundle into `dist/bundles` with `stage --dev`, so each staged host
  part runs from its source tree: a sea host part from its `dist/host/main.mjs`,
  a native one from its built executable; it is never cached.
- `build-storage-scripts` bundles `src/storage/migrate/index.ts` with esbuild
  into `dist/storage-migrate.mjs`, and `src/storage/inspect/index.ts` into
  `dist/storage-inspect.mjs` ([Inspecting a store](#inspecting-a-store));
  `build` depends on it. `node
dist/storage-migrate.mjs init` writes a fresh identity and layout marker into
  the store at `DORIC_STORAGE_PATH`, starting only the staged `sqlite` bundle
  (`DORIC_BUNDLES_PATH`, or `bundles/` beside the script). It exits 0 when the
  marker is already there or once it wrote it, and 2, writing nothing, when the
  store holds keys without a marker or a 1.x database is configured (see
  [Upgrading from 1.x](#upgrading-from-1x)); it never clears a store. `copy` also writes the
  layout marker and the identity, from a 1.x database
  ([Copying a 1.x database](#copying-a-1x-database)). A host started on a
  store without the marker logs `Bundle recovery mode` with the reason
  `Storage is not migrated: run storage-migrate.mjs` and exits 1.
- `migrate` runs `node app/backend/doric-host/dist/storage-migrate.mjs init`
  after `build`, and is never cached. Since S84 the host boots on the `sqlite`
  store; the 1.x migration's
  tests apply the 1.x SQL of
  [`tests/fixtures/postgres-v1/migrations/`](tests/fixtures/postgres-v1/migrations/)
  themselves.
- `serve` and `run` build, then run
  `node app/backend/doric-host/dist/src/index.js`.
- `test` compiles the host and its tests into `dist-tests/` and runs them with
  `node --test`; see [Validation](#validation).

Startup never prepares the store.

Run natively, the host process is also the sandbox provider's host, so it
needs what that provider needs. The sandbox package checks these when it
provisions a sandbox, not at startup, so a missing one makes the first
acquisition fail and the Project end `failed` with `sandbox_acquisition_failed`
([On-demand sandboxes](#on-demand-sandboxes)):

- **Docker**
  ([`packages/docker-sandbox`](../../../packages/docker-sandbox/README.md),
  [`host.ts`](../../../packages/docker-sandbox/src/lib/host.ts),
  [`docker.ts`](../../../packages/docker-sandbox/src/lib/docker.ts),
  [`mapping.ts`](../../../packages/docker-sandbox/src/lib/mapping.ts)):
  - a local Docker daemon: on Linux and macOS the Unix socket from
    `DOCKER_HOST` or `/var/run/docker.sock`, on Windows the named pipe
    `//./pipe/docker_engine` ([Configuration](#configuration));
  - a supported platform: on any platform other than Linux, macOS or Windows,
    provisioning fails with
    `Docker egress is unsupported on platform: <platform>`, where
    `<platform>` is Node's `process.platform`;
  - on Linux, because Doric's sandboxes always use egress networking, three
    checks in this order, each failing provisioning with its own message: a
    Unix connection to the daemon
    (`Docker egress requires a local Linux Docker daemon`); the host network
    namespace, the process's `/proc/self/ns/net` being the same as
    `/proc/1/ns/net`
    (`Docker egress requires access to the host network namespace`); and
    `nft list ruleset` succeeding, which needs `nftables` with
    `CAP_NET_ADMIN` (`Docker egress requires nftables CAP_NET_ADMIN access`).
    On macOS and Windows, Docker Desktop's own network path is used instead;
  - with `DORIC_SANDBOX_SSH=true`: `ssh-keygen`; an executable static
    Dropbear at `/opt/doric/firecracker/dropbearmulti`, else provisioning
    fails with `Docker SSH requires pinned Dropbear: <path>`; and write access
    to `/var/lib/doric/docker`, since for each container the provider deletes
    and recreates `/var/lib/doric/docker/<containerId>` with mode 0700, so a
    host without that access fails provisioning.
- **Firecracker**
  ([`packages/firecracker-sandbox`](../../../packages/firecracker-sandbox/README.md),
  [`preflight.ts`](../../../packages/firecracker-sandbox/src/lib/preflight.ts),
  [`firecracker.ts`](../../../packages/firecracker-sandbox/src/lib/firecracker.ts)):
  an x86_64 Linux host (else `Firecracker requires an x86_64 host`) with
  read-write `/dev/kvm` and `/dev/net/tun`, cgroup v2, IPv4 forwarding,
  `nftables` with network-admin access, Firecracker and jailer v1.16.1 at
  `/usr/local/bin/firecracker` and `/usr/local/bin/jailer`, the kernel,
  initramfs and Dropbear assets under `/opt/doric/firecracker`, the commands
  `debugfs`, `ip`, `mkfs.ext4`, `mount`, `skopeo`, `ssh`, `ssh-keygen`,
  `truncate`, `umoci` and `umount`, and read-write access to the state
  directory `/var/lib/doric/firecracker` and the cache directory
  `/var/cache/doric/firecracker`. The `firecracker` Compose profile packages
  all of these.

## Configuration

The public listener, `0.0.0.0:3000` by default, is the platform's gateway
([`gateway/index.ts`](../../../packages/bundle/src/platform/gateway/index.ts)).
The host process reads the listener and log variables
([`src/index.ts`](src/index.ts)), the bundle and composition paths, and
`DORIC_SANDBOX_PROVIDER`, the variable the shipped composition names in
`alternatives.sandbox.env`
([`src/lib/bundles/boot.ts`](src/lib/bundles/boot.ts)). Every host part of
every bundle, `sqlite` and `core` among them, runs in its own process,
which inherits the host's environment and reads its own variables there
(`DORIC_CREDENTIAL_KEY`, `DORIC_STORAGE_PATH`, the
`DORIC_SANDBOX_*` variables)
([`platform/index.ts`](../../../packages/bundle/src/platform/index.ts)).

- `DORIC_HOST` (default `0.0.0.0`): address the public listener binds
  ([`src/index.ts`](src/index.ts)).
- `DORIC_PORT` (default `3000`): port of that listener, parsed with
  `Number.parseInt`, so only the leading digits count (`3000abc` binds
  `3000`). `0` binds a random free port, and `Doric listening` logs the port
  the platform bound (`platform.publicPort`). A value whose leading digits are not a port 0–65535 fails
  startup at `network_binding` ([`src/index.ts`](src/index.ts)).
- `DORIC_CREDENTIAL_KEY` (no default): the key that encrypts stored credential
  secrets, 32 bytes in standard base64, so exactly 44 characters ending in
  `=`; surrounding whitespace is trimmed, and an empty or whitespace-only
  value counts as missing
  ([`core/src/host/secrets/envelope.ts`](../../../bundles/foundation/core/src/host/secrets/envelope.ts)).
  A set but malformed key fails every credential read and write with
  `DORIC_CREDENTIAL_KEY must be 32 base64-encoded bytes.`, so startup always
  fails at `credential_activation`. A missing key fails startup there only
  once a stored credential holds a secret (`credential_key_required`,
  `DORIC_CREDENTIAL_KEY is required while a stored credential holds a secret.`),
  and it fails every attempt to store a secret
  (`credential_storage_unavailable`,
  `DORIC_CREDENTIAL_KEY is required to store a credential secret.`)
  ([`core/src/host/secrets/records.ts`](../../../bundles/foundation/core/src/host/secrets/records.ts)).
  A startup failure logs only its stage, never these messages
  ([`src/index.ts`](src/index.ts)); [Credentials](#credentials-1) describes
  the store and each key state.
- `DORIC_STORAGE_PATH` (default: the current directory): the `sqlite`
  engine's directory, which must exist and holds `doric.sqlite3`
  ([Database](#database)), and the filesystem the
  [storage protection](#storage-protection) measures
  ([`sqlite`](../../../bundles/foundation/sqlite/README.md#the-file)). Compose sets
  `/var/lib/doric/data`.
- `DORIC_SANDBOX_PROVIDER` (default `docker`): `docker` or `firecracker`. A
  value that exactly matches one of the alternative's `options` selects it;
  any other value, an empty one included, selects its `default`, `docker`
  ([`packages/bundle/src/runtime/composition.ts`](../../../packages/bundle/src/runtime/composition.ts)).
  It applies only when `DORIC_COMPOSITION` is unset; a composition named by
  `DORIC_COMPOSITION`, even the shipped file, is booted as written and names
  its provider in `enabled`
  ([`src/lib/bundles/boot.ts`](src/lib/bundles/boot.ts)).
- `DORIC_SANDBOX_IMAGE` (default `node:22-bookworm`): image every Project
  sandbox runs. A set value is used as written: an empty one is not treated
  as unset and is passed on as the image `''`
  ([`docker/src/host/sandbox.ts`](../../../bundles/sandboxes/docker/src/host/sandbox.ts),
  [`firecracker/src/host/sandbox.ts`](../../../bundles/sandboxes/firecracker/src/host/sandbox.ts)).
  Compose's `docker` profile defaults it to `doric-sandbox:local`.
  - With Docker, the provider pulls the image only when the daemon does not
    already have it, so a local tag that was never built fails the pull, and
    the Project ends `failed` with `sandbox_acquisition_failed`
    ([`provider.ts`](../../../packages/docker-sandbox/src/lib/provider.ts)).
  - With Firecracker, the provider reads no local Docker tag. It reuses the
    ext4 disk it already converted for the same reference in its cache
    directory; otherwise it copies `docker://<image>` with `skopeo` as
    `linux/amd64`, passing no registry credentials, so the image must be
    public. A reference that is empty, contains `://` or contains whitespace
    fails with `Firecracker image must be a public OCI registry reference`
    ([`image.ts`](../../../packages/firecracker-sandbox/src/lib/image.ts)).
- `DORIC_SANDBOX_SSH` (default off): exactly `true` adds loopback-bound user
  SSH access to the active sandbox, with either provider
  ([`docker/src/host/sandbox.ts`](../../../bundles/sandboxes/docker/src/host/sandbox.ts),
  [`firecracker/src/host/sandbox.ts`](../../../bundles/sandboxes/firecracker/src/host/sandbox.ts)).
  Compose profiles default it to `true`, and so do the `docker-runtime` and
  `runtime` images ([`.Dockerfile`](.Dockerfile)).
- `DORIC_SANDBOX_DOCKER_SOCKET` (default off): exactly `true` mounts the
  daemon's Unix socket into every Docker sandbox at `/var/run/docker.sock`.
  The mount happens only over a Unix connection, so never on Windows
  ([`docker/src/host/sandbox.ts`](../../../bundles/sandboxes/docker/src/host/sandbox.ts),
  [`docker.ts`](../../../packages/docker-sandbox/src/lib/docker.ts),
  [`provider.ts`](../../../packages/docker-sandbox/src/lib/provider.ts)). See
  [the sandbox image](#the-sandbox-image).
- `DORIC_SANDBOX_CPUS` (default `4`): CPUs each Docker sandbox may use. Unset
  or empty keeps the default. Any value that is not a whole positive number
  makes the activation of the `docker` bundle fail with
  `DORIC_SANDBOX_CPUS must be a whole positive number, got "<value>"`
  ([`docker/src/host/sandbox.ts`](../../../bundles/sandboxes/docker/src/host/sandbox.ts)):
  the bundle is quarantined, `sandbox/v1` has no provider, the host enters
  recovery mode and startup fails at `bundle_load`
  ([Startup and failures](#startup-and-failures)).
- `DORIC_SANDBOX_MEMORY_MIB` (default `2048`): memory each Docker sandbox may
  use, in MiB, with the same rule and outcome as `DORIC_SANDBOX_CPUS`.
- `DORIC_BUNDLES_PATH` (default: the staged `app/backend/doric-host/dist/bundles`):
  root of the installed bundles
  ([`src/lib/bundles/boot.ts`](src/lib/bundles/boot.ts)). A root that cannot
  be read yields no installed bundle, so the composition's core is not
  installed, the host enters recovery mode
  (`core <id> unavailable: not installed`) and startup fails at `bundle_load`
  ([`discover.ts`](../../../packages/bundle/src/loader/discover.ts),
  [`catalog.ts`](../../../packages/bundle/src/runtime/catalog.ts)).
- `DORIC_COMPOSITION` (default [`composition.json`](composition.json)):
  composition to boot. A custom one is booted as written
  ([`src/lib/bundles/boot.ts`](src/lib/bundles/boot.ts)). A composition that
  cannot be read or parsed puts the host in recovery mode with
  `invalid composition: <reason>`, and startup fails at `bundle_load`
  ([`boot.ts`](src/lib/bundles/boot.ts), [`platform/index.ts`](../../../packages/bundle/src/platform/index.ts)).
- `DORIC_LOG_FILE` (default `doric.log`): file that receives the debug-level
  log; the console shows info and above. A relative path resolves against the
  process's working directory, and the file is appended to, never truncated
  ([`src/index.ts`](src/index.ts)).
- `DOCKER_HOST` (default `/var/run/docker.sock`): the Docker daemon the Docker
  provider reaches on Linux and macOS; a `unix://` URL or an absolute socket
  path is used, and any other value, such as `tcp://…`, falls back to the
  default. On Windows the provider ignores it and uses the named pipe
  `//./pipe/docker_engine`
  ([`packages/docker-sandbox/src/lib/mapping.ts`](../../../packages/docker-sandbox/src/lib/mapping.ts)).

Every Docker sandbox also gets a 4096 MiB writable-layer quota
(`StorageOpt.size`). When the daemon rejects it with a message that mentions
`storage-opt`, `quota` or `size`, the container is created again without a
disk limit; the workspace volume is never limited
([`docker/src/host/sandbox.ts`](../../../bundles/sandboxes/docker/src/host/sandbox.ts),
[`provider.ts`](../../../packages/docker-sandbox/src/lib/provider.ts)). A
Firecracker sandbox has fixed resources, 1 CPU, 512 MiB of memory and a
4096 MiB disk
([`firecracker/src/host/sandbox.ts`](../../../bundles/sandboxes/firecracker/src/host/sandbox.ts)).
Both providers give a sandbox egress networking with the DNS server `1.1.1.1`,
and each pool tries to create a sandbox at most 3 times
(`maxCreateAttempts`) before it fails the waiting acquisitions
([`sandpool.ts`](../../../packages/sandpool/src/lib/sandpool.ts)).

Compose passes `migrate` two variables of a 1.x environment file, empty when
unset, so that `init` refuses a 1.x deployment that has not been copied
([`compose.yaml`](compose.yaml),
[Upgrading from 1.x](#upgrading-from-1x)).

## How the host is built

The host is a small kernel. Everything a user sees — Projects, Threads, tools,
providers, sandboxes, routes and the desktop UI — comes from **bundles** the
kernel loads through the `bundle` platform package
([`packages/bundle`](../../../packages/bundle/README.md)).

```text
src/
├── index.ts            composition root: logger, startup stages, platform boot, shutdown
└── lib/
    └── bundles/
        └── boot.ts        bundle paths, composition, the platform boot (`startHostPlatform`, `hostReady`)
```

From slice S62c3 `src/index.ts` creates no Express app, HTTP server or
Socket.IO server and installs no bridge: the platform binds the public
listener. Slice S63b deleted `src/lib/bridge/` and `src/lib/socket-buffer.ts`
with their tests, and slice S70 removed the dependencies nothing imports any
more: `express`, `socket.io`, `cors`, `@grpc/grpc-js` and
`@bufbuild/protobuf`, and the dev dependencies `socket.io-client`,
`@types/express` and `@types/cors`; the tests import `@bufbuild/protobuf`
from the root dev dependency. The
platform serves `doric.catalog/v1` on the public listener, and
`startHostPlatform` passes it `composition` (`overridesPath`, `read`,
`resolve`), so `Disable` writes `composition.overrides.json`, a later boot
starts that bundle disabled, and `ResetComposition` clears the overrides
([`src/lib/bundles/boot.ts`](src/lib/bundles/boot.ts)). Before S62c3 the kernel owned one Express app,
one Node HTTP server and one Socket.IO server on it, and handed all three to
the bundles as their network
([`src/index.ts`](src/index.ts)); the `transport` bundle registered the REST
routes and Socket.IO namespaces on them until slice S69 deleted them
([`src/host/process/service.ts`](../../../bundles/foundation/transport/src/host/process/service.ts)),
and the `screen-relay` bundle its `/screen/<token>/` upgrades, which it now
serves on its own listener
([`screen-relay/src/host/relay.ts`](../../../bundles/features/screen-relay/src/host/relay.ts)).
Two Socket.IO settings follow from that:

- `destroyUpgrade` is off, so Socket.IO never ends an HTTP upgrade it does not
  own, such as a relayed screen handshake; Socket.IO handles `/socket.io/`
  only.
- `maxHttpBufferSize` is 8,039,084 bytes: the base64 size (4 characters per 3
  bytes) of the largest image attachment the runtime keeps,
  `ATTACHMENT_MAX_BYTES` = 5 MiB, which is 6,990,508 bytes, plus 1 MiB for the
  envelope around it, because a desktop call carries an attachment whole
  (`src/lib/socket-buffer.ts`,
  [`runtime/src/contracts/attachments.ts`](../../../bundles/runtime/runtime/src/contracts/attachments.ts)).
  The kernel keeps the number as its own constant so it imports no bundle;
  `tests/socket-buffer.test.ts` checks it
  against the runtime's limit. A larger message drops the connection.

The host logs through one pino logger: `info` and above to standard output,
and `debug` and above to `DORIC_LOG_FILE`
([Configuration](#configuration), [`src/index.ts`](src/index.ts)). Each line
names its `component`: `startup` for the host's own startup lines, the lines
bundles write through `doric.startup/v1` and every `Bundle recovery mode`
line; and `bundles` for the records bundles write through `doric.log/v1`
([`src/lib/bundles/boot.ts`](src/lib/bundles/boot.ts)). The fatal line
`Doric failed to start` carries no component. How the records are written is
described in
[observability.md](../../../docs/architecture/bundles/observability.md).

The host is built with `npx nx run doric-host:build`, which also stages every
bundle into `dist/bundles`, and tested with `npx nx run doric-host:test`; the
commands and what the tests cover are listed under
[Validation](#validation).

`npx nx run doric-host:bench-rk22` (`cache: false`, depends on `build`) compiles
`tsconfig.spec.json` and runs `dist-tests/tests/bench/rk22.js`, the RK22
latency harness. It is report-only and not run in CI. It copies `dist/bundles`
to a temporary directory, stages the fixture bundle `rk22-bench`
(`tests/fixtures/bundles/rk22-bench/`, descriptors built with `npx buf build`),
writes a copy of `composition.json` with `rk22-bench` added to `enabled`, and
boots the host platform on an empty store in a temporary directory
(`DORIC_STORAGE_PATH`). For each operation (`append`, `event`, `put`, `query`)
it runs 100 warm-up calls and 1,000 measured calls with 1 KiB payloads through
the public listener, and prints JSON lines, an environment line first, with
the p50 and p99. It exits 1 only on an error, refuses `concurrency` and
`durationMs` until S90, checks that no bundle process is left and removes the
store. The baseline is in
[bundle-processes.md](../../../docs/features/bundle-processes.md), "Phase 4:
latency baseline (RK22)".

### Bundles and composition

The host reads the installed bundles below `DORIC_BUNDLES_PATH` and the
composition at `DORIC_COMPOSITION` (both under
[Configuration](#configuration);
[`src/lib/bundles/boot.ts`](src/lib/bundles/boot.ts)). The shipped
[`composition.json`](composition.json):

- names `core` as the core and enables these 32 bundles, in this order:
  `transport`, `sqlite`, `core`, `host-config`, `files`, `web`, `git`,
  `threads`, `terminal`, `usage`, `resources`, `screen`, `screen-relay`,
  `runtime`, `default`, `openai`, `openrouter`, `codex`, `claude`,
  `claude-login`, `docker`, `notifications`, `layout`, `account`,
  `workspace`, `settings`, `chat`, `history`, `comments`, `openui`,
  `papercraft` and `mcp`;
- chooses `sqlite` as the provider of `storage/v2`;
- requires the contracts `runtime/v2`, `executor/v1`, `sandbox/v1`,
  `models/v1` and `host-config/v1` and the bundle `transport`: the host does
  not serve without an active provider of each
  ([Startup and failures](#startup-and-failures));
- offers the `sandbox` alternative: `DORIC_SANDBOX_PROVIDER` picks `docker`,
  the default and the one `enabled` lists, or `firecracker`, which then takes
  the place of `docker` in `enabled`.

From slice S62c3 no bundle runs in the host process: the platform spawns
every host part as its own process, in activation order, and the start-step
lines follow that order. The text below, up to the bundle list, describes
the kernel path before S62c3.

The kernel runs four kinds of bundle in its own process
(`partition.ts`):

- the **foundation**: the providers the composition chooses under `providers`
  for a contract the core provides or requires
  ([`catalog.ts`](../../../packages/bundle/src/runtime/catalog.ts));
- the core;
- the **embedded** bundles, which the kernel path's `startBundles` accepted as
  in-memory bundles with no directory
  (`partition.ts`); the
  shipped host passed none and the platform has no such option
  ([`platform/index.ts`](../../../packages/bundle/src/platform/index.ts),
  `PlatformOptions`);
- the bundles the composition lists under `resident`.

In the shipped composition that makes five kernel bundles, in their activation
order: `sqlite` (the foundation), `core`, `host-config`, `screen-relay` and
`transport`. The other 27 run in a generation process the kernel forks,
which inherits the host's environment
([`src/lib/bundles/boot.ts`](src/lib/bundles/boot.ts)). How generations are
started, switched and respawned is described in
[process-isolation.md](../../../docs/architecture/bundles/process-isolation.md),
and the composition format in
[composition-and-distribution.md](../../../docs/architecture/bundles/composition-and-distribution.md).

A custom `DORIC_COMPOSITION` is booted as written. A bundle it leaves out is
absent, and every bundle that requires a contract only the missing bundle
provides is quarantined. Leaving out `workspace` quarantines `files`, `git`,
`terminal`, `resources`, `mcp`, `screen` and `usage`, each of which requires a
`workspace.*` contract, and `papercraft`, which requires `files/v1` (their
`manifest.json` files under [`bundles/features/`](../../../bundles/features)).
A bundle no other bundle requires, such as `account`, is simply absent, and
nothing reports it. A composition whose `required` entry names a contract or
a bundle that is not active does not start. A composition with no `required`
block has no requirements: the host then serves whatever activates, even with
no `transport` and so with no route. A composition the host cannot read also
gets no requirements; the platform refuses it at `bundle_load`
([`src/lib/bundles/boot.ts`](src/lib/bundles/boot.ts)).

What each bundle the host composes does, in one line, grouped by the folder it
lives in; each bundle's README is the home of its contracts and behavior.

In `bundles/foundation/`:

- [`transport`](../../../bundles/foundation/transport/README.md) serves the
  `doric.api.*` services that the gateway exposes on the public listener; its
  REST routes, Socket.IO namespaces and `doric.network/v1` registration were
  deleted in slice S69.
- [`sqlite`](../../../bundles/foundation/sqlite/README.md) provides `storage/v2`, through which
  every bundle stores its documents, streams and blobs, and `storage.kv/v1`,
  which only the platform calls, over one SQLite file ([Database](#database)).
- [`core`](../../../bundles/foundation/core/README.md) provides the basic
  services, among them `hooks/v1`, `log/v1`, `tools/v1`, `skills/v1`,
  `settings/v1`, `secrets/v1`, `events/v1` and `models/v1`
  ([`core/manifest.json`](../../../bundles/foundation/core/manifest.json)); the
  host SDK registers each bundle's own `src/skills/*/SKILL.md` with
  `skills/v1` from that bundle's process, after its `activate`, in lexical
  folder order
  ([`sdk/host/skills.ts`](../../../packages/bundle/src/sdk/host/skills.ts)).
- [`host-config`](../../../bundles/foundation/host-config/README.md) owns the
  configuration (the `settings/v1` space `host-config.configuration/v1`) and
  provides `host-config/v1`, the active configuration and the `PUT /config`
  pipeline; it names the credentials the configuration references, so deleting
  one is refused
  ([`host-config/src/host/configuration.ts`](../../../bundles/foundation/host-config/src/host/configuration.ts)).

Runtime:

- [`runtime`](../../../bundles/runtime/runtime/README.md) owns Projects,
  Threads, their queues, the sandbox leases, recovery and the prompt runner,
  and provides `runtime/v2`, `runtime.threads/v1`, `runtime.workspace/v1`,
  `runtime.lease/v1` and the other `runtime.*` contracts. For each prompt run
  the runner builds a `Host`, the object through which that prompt's tools
  reach its workspace and sandbox, and binds it, with the sandbox, to the
  prompt's `projectId`, `threadId` and `promptId` until the run settles. The
  contracts a tool calls, such as `runtime.workspace/v1`, forward each call to
  the `Host` bound to the calling prompt's scope; a call from a prompt whose
  run has settled, or whose scope names another Project or Thread, fails with
  `Thread control is no longer active.`
  ([`domain/bindings.ts`](../../../bundles/runtime/runtime/src/host/domain/bindings.ts),
  [`rpc/workspace.ts`](../../../bundles/runtime/runtime/src/host/rpc/workspace.ts)).
- [`default`](../../../bundles/runtime/default/README.md) provides
  `executor/v1`, the default agent: system prompt, skills, tools, model
  resolution and provider history.

Sandboxes (one of the two, by `DORIC_SANDBOX_PROVIDER`), each providing
`sandbox/v1`:

- [`docker`](../../../bundles/sandboxes/docker/README.md): one
  durable-workspace container per Project.
- [`firecracker`](../../../bundles/sandboxes/firecracker/README.md): one
  microVM per Project.

Model providers, each providing a `models.provider/v1` kind:

- [`openai`](../../../bundles/providers/openai/README.md): OpenAI Responses.
- [`openrouter`](../../../bundles/providers/openrouter/README.md): OpenRouter,
  with its live catalog and structured-output repair.
- [`codex`](../../../bundles/providers/codex/README.md): Codex, internal and not
  advertised.
- [`claude`](../../../bundles/providers/claude/README.md): Claude Code
  subscription login.

Features:

- [`files`](../../../bundles/features/files/README.md): the agent's file tools
  and the desktop's file views, over `runtime.workspace/v1` and
  `runtime.lease/v1`.
- [`web`](../../../bundles/features/web/README.md): the agent's web research.
- [`git`](../../../bundles/features/git/README.md): Git repository tools and
  the desktop's changes, over `runtime.workspace/v1` and `runtime.lease/v1`.
- [`threads`](../../../bundles/features/threads/README.md): the delegation
  tools `thread-spawn`, `thread-list`, `thread-get`, `thread-events`,
  `thread-send`, `thread-restart`, `thread-interrupt` and `thread-terminate`,
  over `runtime.threads/v1` only
  ([`threads/src/host/part.ts`](../../../bundles/features/threads/src/host/part.ts)).
- [`terminal`](../../../bundles/features/terminal/README.md): tracked shell
  commands and manual terminal sessions, `terminal/v1`.
- [`usage`](../../../bundles/features/usage/README.md): Thread usage and cost,
  `usage/v1`.
- [`resources`](../../../bundles/features/resources/README.md): the host
  machine and Project sandbox resource monitor, `resources/v1`.
- [`screen`](../../../bundles/features/screen/README.md): the xpra HTML5
  screen of a Project's sandbox.
- [`screen-relay`](../../../bundles/features/screen-relay/README.md): the
  `/screen/<token>/` relay of every Project screen, on the host's own origin.
- [`claude-login`](../../../bundles/features/claude-login/README.md): the
  in-app Claude Code sign-in, stored as the `Claude` API token credential.
- [`comments`](../../../bundles/features/comments/README.md): anchored
  comments and their durable events, `comments/v1`.
- [`openui`](../../../bundles/features/openui/README.md): UI answers in the
  conversation, the question form and its answers.
- [`papercraft`](../../../bundles/features/papercraft/README.md): live
  previews of a Project's code as conversation nodes.
- [`mcp`](../../../bundles/features/mcp/README.md): MCP servers per Project,
  their tools for its prompts and OAuth sign-in, `mcp/v1`.

Desktop (client parts the desktop downloads through the
[desktop bridge](#the-desktop-bridge)):

- [`notifications`](../../../bundles/desktop/notifications/README.md): a
  native notice when a prompt finishes outside the reader's view.
- [`layout`](../../../bundles/desktop/layout/README.md): the workspace window's
  frame and its slots.
- [`account`](../../../bundles/desktop/account/README.md): the reader's
  account status and menu, and About.
- [`workspace`](../../../bundles/desktop/workspace/README.md): Projects,
  Threads and the selection the window shows.
- [`settings`](../../../bundles/desktop/settings/README.md): the settings
  window.
- [`chat`](../../../bundles/desktop/chat/README.md): the transcript, the
  composer and the execution picker.
- [`history`](../../../bundles/desktop/history/README.md): local per-Thread
  conversation history snapshots.

### Startup and failures

Startup runs in named stages. The host keeps one current stage, which starts
as `bootstrap`, and names its own stages; a bundle names the stage of its start
step through the platform contract `doric.startup/v1`, which the platform's router
serves in the host process
([`platform/index.ts`](../../../packages/bundle/src/platform/index.ts)): `stage(name)` sets the current stage, and
`log({ level, fields, message })` writes one line at `level` (`debug`,
`info`, `warn` or `error`) with component `startup`
([`src/index.ts`](src/index.ts)). The contract's full shape and the table of
every startup line are in
[observability.md](../../../docs/architecture/bundles/observability.md#the-hosts-startup-record-doricstartupv1).
In order:

1. `bootstrap`: the host reads the composition and applies the chosen
   alternatives, then logs `Doric starting` with `host`, `port` and
   `alternatives` ([`src/lib/bundles/boot.ts`](src/lib/bundles/boot.ts)). A
   composition it cannot read is handed on as a path and refused at
   `bundle_load`.
2. `bundle_load`: it logs `Loading bundles` and calls `startHostPlatform`
   ([`src/lib/bundles/boot.ts`](src/lib/bundles/boot.ts)). That reads the
   composition with `composition.overrides.json` applied, discovers the
   staged bundles and resolves generation 1. A composition that cannot be
   read, or a resolution in recovery (a core or chosen foundation provider
   that cannot activate), logs `Bundle recovery mode` with `reason`
   (component `startup`) and throws `BundleRecoveryError` before the platform
   starts
   ([`catalog.ts`](../../../packages/bundle/src/runtime/catalog.ts)). The
   composition's `required` contracts and bundles are checked only after the
   bundle processes start (step 3). Otherwise it indexes the staged
   `descriptors.binpb` files (`readStagedCatalogIndex`) and starts the
   platform (`startPlatform`), which spawns each host part as its own process
   in activation order: the command of the staged bundle's
   `host/command.json` when it has one, else its `host/doric-<bundleId>`
   executable
   ([`staged.ts`](../../../packages/bundle/src/platform/staged.ts)). `build-bundles` stages with `--dev`, which writes a
   `command.json` pointing at the source tree's
   `<bundleDir>/dist/host/main.mjs` for a sea host part, or at its built
   executable for a native one
   ([`cli.ts`](../../../packages/bundle/src/build/cli.ts)). Client-only
   bundles are active and never spawned. Each bundle's `descriptors.binpb` holds only its own
   protos, so the boot merges the generated files of the 13 basic host
   contracts from `bundle/contracts/gen` into the index (`withBasicContracts`
   of `bundle/platform`;
   the staged descriptors win where both hold a file).
3. Once the boot settled, the platform checks the composition's `required`
   contracts and bundles: one with no active provider (a missing runtime
   among them, since `runtime/v2` is required) sets `structuralFault`, and
   the host logs `Bundle recovery mode` with `reason` (component `startup`),
   shuts the platform down and throws `BundleRecoveryError`, so startup fails
   at the stage last set. Before any other bundle activates, the platform
   checks the platform's keys in `sqlite` (`afterBackends`): a store without
   the layout marker sets `structuralFault` to `Storage is not migrated: run
storage-migrate.mjs` (`storage_not_migrated`), which the host logs as
   `Bundle recovery mode`; otherwise it reads the storage identity and writes
   the host's heartbeat
   ([`platform/index.ts`](../../../packages/bundle/src/platform/index.ts),
   [`storage-keys.ts`](../../../packages/bundle/src/platform/storage-keys.ts)).
4. Before the public listener binds (the platform's `beforeListen` step),
   the host logs `Bundles loaded` with `bundleCount` (the catalog's active
   entries), `skillCount` (`skills/v1.List`) and `toolCount`
   (`tools/v1.List`), both called as `doric`, then runs `onHostStartHook`
   of `doric.app.hooks/v1`: the bundles' start steps, one after another in
   activation order, the order of the composition's `enabled` list after the
   foundation and the core. A step that names a stage runs in it; one that
   names none runs in the stage the previous step left. With the shipped
   composition:
   - the `core` bundle's start step first opens `storage/v2` (its
     `Register`), so a refused `Register` fails the start;
   - `credential_activation`: `core` logs `Activating stored credentials` and
     reads the stored credentials once through `secrets/v1`, so an unusable
     `DORIC_CREDENTIAL_KEY` fails here
     ([`core/src/host/services.ts`](../../../bundles/foundation/core/src/host/services.ts)).
   - `configuration_activation`: `host-config` logs
     `Activating Doric configuration`, reads the stored configuration,
     prepares its model providers through `models/v1` and logs
     `Doric configuration activated` with `configRevision`, `providerCount`,
     `executionModel` and `maxTurns`
     ([`host-config/src/host/configuration.ts`](../../../bundles/foundation/host-config/src/host/configuration.ts)).
   - `transport` names no stage, so its step runs in
     `configuration_activation`: its process service logs
     `Network interfaces configured` with `apiServices`
     ([`transport/src/host/process/service.ts`](../../../bundles/foundation/transport/src/host/process/service.ts)).
   - `sandbox_pool`: the sandbox provider logs `Configuring sandbox pool` with
     `sandboxProviderName`, then `Sandbox pool configured` with
     `sandboxProviderName`, `sandboxImage`, `sandboxResources`, `minIdle`,
     `maxSandboxes`, `maxCreateAttempts`, `networkMode: 'egress'`,
     `sshEnabled` and, for `docker` only, `dockerSocketShared`. The pool itself
     is built at activation
     ([`docker/src/host/start.ts`](../../../bundles/sandboxes/docker/src/host/start.ts),
     [`docker/src/host/sandbox.ts`](../../../bundles/sandboxes/docker/src/host/sandbox.ts),
     [`firecracker/src/host/start.ts`](../../../bundles/sandboxes/firecracker/src/host/start.ts)).
   - `workspace_reconciliation`: the runtime logs
     `Reconciling persisted projects and threads`, reconciles the stored
     Projects and Threads and logs `Workspace reconciled` with
     `interruptedThreads` and `interruptedProjects`
     ([Host restarts](#host-restarts),
     [`runtime/src/host/lifecycle.ts`](../../../bundles/runtime/runtime/src/host/lifecycle.ts)).

   At the end of `beforeListen` the host enters `network_binding` and logs
   `Binding HTTP listener` with `address` (`DORIC_HOST:DORIC_PORT`, an IPv6
   host in brackets); the platform then binds the public listener, so a
   bind failure fails at `network_binding`.

5. `hostReady` runs `onHostReadyHook` as `doric`; a failure is logged at
   `warn` as `onHostReadyHook failed` with `code` and `reason`, and startup
   goes on. The host then logs `Doric listening` with `host`, `port`
   (`platform.publicPort`, the bound port, so `DORIC_PORT=0` logs the port
   actually bound) and `alternatives`, and enters the stage `ready`
   ([`src/index.ts`](src/index.ts)).

A bundle process writes its log lines through `doric.log/v1`, and the host
logs them with component `bundles`; they are not ordered against the host's
own lines.

A failure in any stage logs `Doric failed to start` at level `fatal` with only
the `stage` field, and the process exits with code 1
([`src/index.ts`](src/index.ts)). The error itself is not logged: a start step
that throws makes `onHostStartHook`, and so `startHostPlatform`, reject
without a log line after the platform shut down what started
([`src/lib/bundles/boot.ts`](src/lib/bundles/boot.ts)), and a
`network_binding` failure, such as a port in use, is not logged either. The
last line before `Doric failed to start` shows how far startup got, for
instance `Activating stored credentials`. Only a recovery-mode failure logs its reason,
in a `Bundle recovery mode` line.

- A bundle that fails validation or activation is **quarantined**, logged as
  `Bundle quarantined` with its reasons, and the others keep serving. The
  desktop splash lists quarantined bundles and can disable one, or return to
  the default composition. Each action writes or deletes
  `composition.overrides.json` beside the active composition and publishes a
  new generation, whose catalog leaves the disabled bundles out; a change the
  running kernel cannot take, because its own bundles would change, stays in
  the file. The kernel applies the file on every start, so a disabled bundle
  stays disabled until the file is deleted
  ([`composition-actions.ts`](../../../packages/bundle/src/platform/composition-actions.ts),
  `kernel.ts`;
  [composition-and-distribution.md](../../../docs/architecture/bundles/composition-and-distribution.md#composition-overrides),
  [splash-and-recovery.md](../../../docs/architecture/bundles/splash-and-recovery.md)).
- A core that cannot activate, or a composition whose `required` contracts or
  bundles are not all active, puts the host in **recovery mode**. The host has
  no recovery surface of its own; in every case it logs `Bundle recovery mode`
  with `reason` (component `startup`) and throws `BundleRecoveryError`. When
  the resolution is in recovery (the core cannot activate), this happens
  before the platform starts, at `bundle_load`. When a `required` entry is
  not active once the bundle processes started (`structuralFault`), the host
  first shuts the platform down, and startup fails at the stage last set
  ([`src/lib/bundles/boot.ts`](src/lib/bundles/boot.ts),
  [`platform/index.ts`](../../../packages/bundle/src/platform/index.ts)). A quarantined
  sandbox provider, for instance after an invalid `DORIC_SANDBOX_CPUS`, leaves
  `sandbox/v1` without a provider and so takes this path.
- A required provider lost after boot, when a generation becomes active
  without it, ends the host through the platform's `exit` (the host flushes
  its log and exits with code 1), so a supervisor restarts the host;
  `compose.yaml` gives `docker` and `firecracker` `restart: on-failure` and
  `stop_grace_period: 30s`.

From slice S62c3 every recovery-mode failure is logged by `startHostPlatform`
as `Bundle recovery mode` with `reason` (component `startup`) and throws
`BundleRecoveryError`; the kernel paths above (component `platform`,
`kernel.ts`) no longer run in the host.

### Shutdown

`SIGINT` or `SIGTERM` closes the host once
([`src/index.ts`](src/index.ts)): `platform.shutdown()` closes the public
listener, runs the stop steps (`onHostStopHook`, as `doric`, within the
platform's deadline) and stops every bundle process; the host then flushes
its log and exits with code 0. In the shipped composition `runtime`'s stop
step suspends every live Project ([Host restarts](#host-restarts)).

The signal handlers:

- are installed only once the host logs `Doric listening`; a signal during
  startup ends the process with Node's default handling, without these steps;
- are installed with `process.once`, one for each signal: a second signal of
  the same name ends the process at once with Node's default handling, and
  the other signal while the host closes does nothing more;
- leave a rejected step unhandled: an error in any step becomes an unhandled
  promise rejection, which Node's default handling turns into an exit with
  code 1;
- call `process.exit(0)` once `platform.shutdown()` resolves.

### The desktop bridge

> Removed in slice S63b with `src/lib/bridge/{socket,catalog}.ts`: the desktop
> reaches the host over Connect, through Electron main's `doric:connect` relay
> ([`connect-relay.ts`](../../desktop/doric/src/platform/bridge/connect-relay.ts),
> [`host/connect.ts`](../../desktop/doric/src/platform/host/connect.ts)). What
> follows records the removed bridge; its rewrite belongs to phase 8 of
> [the spec](../../../docs/designs/grpc-processes.md).

The kernel's one Socket.IO namespace was `/doric/bridge`, on the same server
(`src/lib/bridge/socket.ts`). The host created one Socket.IO server and handed
it both to the bridge and, as `sockets` of `doric.network/v1` (removed in slice
S69), to the bundles, so `/doric/bridge` shared it with the namespaces
`transport` opened there: `/status`, `/projects` and `/threads`.
Through the bridge the
desktop calls the contracts of the host's bundles. Each message is emitted
under its `kind` and carries the whole envelope message, whose shapes are
defined in
[`envelope/messages.ts`](../../../packages/bundle/src/runtime/envelope/messages.ts)
and described in
[The envelope](../../../docs/architecture/bundles/process-isolation.md#the-envelope);
the bridge's place in distribution is described in
[composition-and-distribution.md](../../../docs/architecture/bundles/composition-and-distribution.md#the-contract-doriccatalogv1).
`call` and `subscribe` carry, besides `id`, `contract`, `method` and `input`,
the call fields `caller { bundleId, version, generation }`,
`trace { traceparent }`, `deadline` (epoch milliseconds, `0` for none),
`generation` (a non-negative integer) and an optional `scope`; `cancel` and
`unsubscribe` carry only `id`, a non-empty string
([`envelope/messages.ts`](../../../packages/bundle/src/runtime/envelope/messages.ts)).
The call fields must be present for a message to parse, but the bridge reads
only `deadline` and `scope` of them. It ignores `caller`, `trace` and
`generation`, and on a `call` also `provider`, `record` and `oneway`: every
request is made in the kernel's active view as principal `doric`, with only
the call's abort signal and its deadline, so it starts a new trace in the
kernel rather than carrying the desktop's
(`src/lib/bridge/socket.ts`).

- `call { id, contract, method, input, … }`: the host calls the method and
  answers `result { id, ok: true, output }` or
  `result { id, ok: false, error: { code, message, details? } }`.
- `cancel { id }`: the host aborts that call's signal; the call still answers
  with its `result`.
- `subscribe { id, contract, method, input, … }`: the host opens a stream
  method, emits each item as `event { id, values: [item] }`, and the end of
  the stream or its failure as `end { id, error? }`.
- `unsubscribe { id }`: the host disposes that stream without an `end`.

The host keeps the open calls and the open streams of a connection by `id`.
When two calls are open under the same `id`, the one that settles first
answers and removes the entry, so the other never gets a `result`. Until then
`cancel` aborts only the later call; once the first one settles, `cancel`
reaches neither, though the other is still open. A `subscribe` under the `id`
of an open stream replaces it: the earlier stream's items are dropped and it
ends without an `end`. If the earlier stream had already
opened, nothing disposes it afterwards, not even a disconnect; if it opens
after the replacement, it is disposed at once
(`src/lib/bridge/socket.ts`).

The host checks each request in this order, and the first check that fails
decides the answer:

1. the message parses and its `kind` is the event it arrived on;
2. the method is exposed to the desktop, after waiting for a respawning
   generation's provider;
3. a stream method is opened by `subscribe` and any other by `call`;
4. a tuple input is an array.

The rules behind each check:

- A message that does not parse, or whose `kind` does not match the Socket.IO
  event it arrived on, is logged as `Refused a malformed host bridge message`
  with that event as `kind`. A malformed `call` or `subscribe` whose `id` is a
  string is answered with `invalid_input` (`Malformed call message.` in a
  `result`, or `Malformed subscribe message.` in an `end`); any other
  malformed message gets no answer
  (`src/lib/bridge/socket.ts`).
- The host checks the form of `scope` only, while it parses the message: it
  first drops each key that does not match `^[A-Za-z][A-Za-z0-9_.-]{0,63}$`
  and each value that is not a string, then refuses, as a malformed message,
  a scope with more than 16 keys or a value longer than 512 characters
  ([`envelope/messages.ts`](../../../packages/bundle/src/runtime/envelope/messages.ts),
  [`contracts/call.ts`](../../../packages/bundle/src/contracts/call.ts)). What
  remains is passed to the method. The host does not check the keys against
  the provider manifest's `desktopScope`: the desktop's main process is what
  refuses a scope key the manifest does not list there, answering
  `invalid_input` with `Scope key "<key>" is not declared for <contract>.`
  ([`dispatcher.ts`](../../desktop/doric/src/platform/bridge/dispatcher.ts),
  [`client-routing.ts`](../../desktop/doric/src/platform/bridge/client-routing.ts));
  the field is declared in
  [`manifest.ts`](../../../packages/bundle/src/runtime/manifest.ts).
- Only a method whose declaration carries `expose: 'desktop'` is served, and
  only while the contract has an active provider. For a contract the platform
  publishes, exposure always comes from the platform's specification and the
  provider's own declaration is ignored when a call arrives. These contracts
  are the basic contracts (`hooks/v1`, `log/v1`, `tools/v1`, `skills/v1`,
  `settings/v1`, `secrets/v1`, `storage/v1`, `events/v1`, `models/v1` and the
  rest of the table in
  [`contracts/basic/index.ts`](../../../packages/bundle/src/contracts/basic/index.ts))
  and the `doric.*` platform contracts
  ([`contracts/platform.ts`](../../../packages/bundle/src/contracts/platform.ts)).
  A provider of one of them that declares an exposure the platform does not
  give is refused when its bundle is built and when it registers
  ([`exposure.ts`](../../../packages/bundle/src/runtime/exposure.ts),
  [`services.ts`](../../../packages/bundle/src/runtime/services.ts),
  [`build/record.ts`](../../../packages/bundle/src/build/record.ts),
  `bridge/socket.ts`). Any other method answers
  `unavailable` with the message
  `<contract> <method> is not available to the desktop.` See
  [Exposure to a desktop window](../../../docs/architecture/bundles/services-and-channels.md#exposure-to-a-desktop-window).
  `tests/bridge-exposure.snapshot.json`
  is a frozen copy of the exposed methods and scope keys of the built
  composition; `tests/bridge-exposure.test.ts`
  fails when the declarations depart from it.
- `call` on a stream method answers `invalid_input` with the message
  `<contract> <method> is a stream; subscribe to it.`, and `subscribe` on a
  method that is not a stream ends with `invalid_input` and the message
  `<contract> <method> is not a stream.`
- An input whose schema is a tuple must be an array, which is spread as the
  method's arguments; otherwise the call answers, or the stream ends with,
  `invalid_input` and the message
  `Invalid input for <contract> <method>: expected the argument tuple.` Any
  other input is passed as the one argument.

A disconnect aborts every open call and disposes every open stream
(`src/lib/bridge/socket.ts`).

The kernel also provides the distribution members of `doric.catalog/v1`, which
the desktop reads through the bridge to download, verify and resolve the
client and desktop parts of a host generation
(`src/lib/bridge/catalog.ts`). Each member works
on the generation its call is pinned to, where `0` means the active one; a
call through the bridge is always pinned to `0`, so the desktop reads the
active generation
(`src/lib/bridge/socket.ts`):

- `distribution` answers that generation's `DistributionCatalog`: `generation`;
  `hostBoot`, a random UUID each host process draws when it starts its bundles
  ([`src/lib/bundles/boot.ts`](src/lib/bundles/boot.ts)), which with
  `generation` names a host generation; `platformVersion`; the `composition`;
  the `storage` identity once resolved; `host`, the live `CatalogSnapshot`;
  and `bundles`, each with its files (`path`, `sha256`, `size`) and its live
  state and reasons. A bundle embedded in the kernel has no directory, so its
  contract documents are served from memory; the shipped host embeds none.
  The files of a generation are computed once, while its bundle states and
  storage identity are read live on each call. The full shape is described in
  [composition-and-distribution.md](../../../docs/architecture/bundles/composition-and-distribution.md#the-contract-doriccatalogv1).
- `artifact({ sha256 })` answers `{ sha256, base64 }` for a file a retained
  generation lists. It looks in the active generation first, then in each
  other retained one, and reads the file and checks its hash again; a file
  that cannot be read or whose hash differs moves on to the next generation.
  When none serves it, the call fails with `not_found` and the message
  `No retained generation distributes an artifact with SHA-256 <sha256>.`
- `watch` starts from the call's generation and emits `{ generation }` each
  time another generation becomes active; a respawn of the same generation
  emits nothing.

## Project and Thread lifecycle

### States

The [`runtime`](../../../bundles/runtime/runtime/README.md) bundle owns this
lifecycle, and its README is the home of the contracts below
([`domain/service.ts`](../../../bundles/runtime/runtime/src/host/domain/service.ts),
[`domain/runner.ts`](../../../bundles/runtime/runtime/src/host/domain/runner.ts)).
A Project's state is `queued`, `ready`, `cancelling`, `cancelled` or `failed`;
a Thread's adds `running`. `cancelled` and `failed` are terminal
([`contracts/model.ts`](../../../bundles/runtime/runtime/src/contracts/model.ts)).

- Create a Project first, then create its Threads explicitly. Project creation
  does not create a conversation.
- A new Project is `queued` and starts acquiring its sandbox at once, with its
  id as the sandbox identity. It becomes `ready` once the sandbox is acquired;
  an acquisition that fails ends it `failed` with the error code
  `sandbox_acquisition_failed`.
- A new Thread is `queued`, in `/workspace`, or, for a child, in its parent's
  current directory. It becomes `ready` at once when its Project holds a
  sandbox, and otherwise when the sandbox arrives
  ([`store/threads.ts`](../../../bundles/runtime/runtime/src/host/store/threads.ts)).
- Threads process prompts through `ready -> running -> ready`.
- Termination goes `cancelling -> cancelled`, or `cancelling -> failed` when it
  carries an error code, and stays terminal.

### Stop, rewind, terminate, delete

- **Stop** (`POST /threads/:id/interrupt`) closes a durable per-Thread dispatch
  gate and aborts the active prompt. The prompt finishes with
  `prompt.finished` `status: cancelled` and `reason: interrupted`, keeping the
  history it wrote. Queued inputs stay accepted but wait until
  `POST /threads/:id/queue/resume` reopens the gate. Repeated stops are
  idempotent, the gate survives a host restart, and a stop never interrupts
  child Threads
  ([`domain/runner.ts`](../../../bundles/runtime/runtime/src/host/domain/runner.ts)).
- **Rewind** replaces an edited turn. It requires an idle Thread with an empty
  queue (`busy` otherwise), discards that turn and every later one, and
  enqueues the replacement as a new prompt. A Thread an agent opened cannot be
  rewound (`forbidden`), and a Project for which the process holds no runtime
  answers `inactive`
  ([`domain/service.ts`](../../../bundles/runtime/runtime/src/host/domain/service.ts),
  [`domain/runner.ts`](../../../bundles/runtime/runtime/src/host/domain/runner.ts));
  how the route maps these answers is in [Request rules](#request-rules).
- **Terminating a Thread** cancels its entire subtree but leaves other Threads
  and the Project environment available.
- **Terminating a Project** cancels all its Threads before releasing its lease.
  A lease that does not release ends the Project `failed` with
  `sandbox_release_failed`
  ([`domain/service.ts`](../../../bundles/runtime/runtime/src/host/domain/service.ts),
  [`domain/runner.ts`](../../../bundles/runtime/runtime/src/host/domain/runner.ts)).
- Cancellation is cooperative: it aborts the running prompts and does not undo
  sandbox changes.
- Projects do not expire automatically: nothing in the runtime ends an idle
  Project. Terminate unused Projects to release their environments
  ([`domain/service.ts`](../../../bundles/runtime/runtime/src/host/domain/service.ts),
  [`domain/runner.ts`](../../../bundles/runtime/runtime/src/host/domain/runner.ts)).
- **Physical deletion** of a Thread requires its whole subtree to be terminal,
  and of a Project requires the Project and every Thread to be terminal;
  otherwise it answers `active`. A Thread an agent opened is deleted only once
  it is archived (`forbidden` otherwise). Deleting a Project removes its
  records and then discards its workspace through `sandbox/v1`: the Docker
  provider removes the durable volume, the Firecracker provider has nothing to
  remove. A discard that fails is logged as `Project workspace discard failed`
  and the deletion stands
  ([`store/projects.ts`](../../../bundles/runtime/runtime/src/host/store/projects.ts),
  [`store/threads.ts`](../../../bundles/runtime/runtime/src/host/store/threads.ts),
  [`domain/service.ts`](../../../bundles/runtime/runtime/src/host/domain/service.ts)).

### Host restarts

A Project survives a host restart. A host stop is not a termination
([`lifecycle.ts`](../../../bundles/runtime/runtime/src/host/lifecycle.ts),
[`domain/service.ts`](../../../bundles/runtime/runtime/src/host/domain/service.ts),
[`store/threads.ts`](../../../bundles/runtime/runtime/src/host/store/threads.ts),
[`store/projects.ts`](../../../bundles/runtime/runtime/src/host/store/projects.ts)):

1. The stop releases the lease, writes the Project back as `queued` (it needs a
   sandbox again) and its non-terminal Threads as `ready`, and _pauses_ the
   running prompt. The prompt stays unfinished, with
   `prompt.paused { reason: 'host_stopped' }`, so the next boot takes it up
   again. A lease that does not release leaves the Project `queued` with
   `sandbox_release_failed`. After the stop, creating a Project fails with
   `Doric is shutting down.`
2. The next boot reconciles the Threads: a prompt whose run started but never
   recorded a pause gets `prompt.paused { reason: 'host_restarted' }`, because
   the restart is what interrupted it, and a non-terminal Thread becomes
   `ready`, with no active prompt and no error code other than `storage_low`.
3. It reconciles the Projects: a non-terminal Project becomes `queued`, with no
   error code. A Thread or Project a crash left `cancelling` becomes
   `cancelled` instead: reviving it would resurrect work the reader stopped.
4. It takes up the prompts the host owes: every unfinished prompt that is not
   superseded (a paused prompt is superseded by the next input the reader
   sends straight to the Thread), that is not paused by the reader or by low
   storage, on a Thread whose dispatch gate is open — one whose pause
   the stop recorded, one whose restart only the boot discovered, or one that
   never started. For each Project holding such prompts it brings the Project
   back, which starts acquiring the Project's own sandbox, and re-enqueues
   those prompts in the order the log accepted them, each opening its next
   attempt with `prompt.resumed { attempt }`.
5. It brings back every other non-terminal Project, so each starts acquiring
   its sandbox too, after the Projects of step 4.

These steps run at the `workspace_reconciliation` stage, before HTTP starts
listening, while sandbox acquisition continues in the background so full
capacity cannot block boot. A finished prompt never runs again.

A prompt the host has already taken up twice is closed as a failure instead,
with `resume_exhausted` and a message telling the reader to send the prompt
again, so a host that keeps dying on one prompt stops circling it. An
interrupted prompt resumes from the provider history persisted as its run
advanced — the assistant turns and tool results it already had; a history that
ends in a tool call the restart interrupted is answered before it continues,
and the reader's own input is never repeated. The reader can take up an
unfinished prompt through `POST /threads/:id/resume`, which no budget bounds
([`domain/prompts.ts`](../../../bundles/runtime/runtime/src/host/domain/prompts.ts),
[`store/progress.ts`](../../../bundles/runtime/runtime/src/host/store/progress.ts),
[`default/src/host/executor.ts`](../../../bundles/runtime/default/src/host/executor.ts)).

### On-demand sandboxes

A process holds a live runtime only for the Projects it has brought back. The
other operations treat a Project without one this way
([`domain/service.ts`](../../../bundles/runtime/runtime/src/host/domain/service.ts)):

- Sending a prompt, resuming a prompt or reopening the queue of a Project that
  has no runtime brings it back first: it reacquires its sandbox with the
  Project's own identity, sets the Project and its Threads `ready`, and then
  runs the prompt, keeping arrival order when several prompts race to bring it
  back. A Project that cannot come back answers `inactive`.
- A read that needs a lease never brings a Project back. It answers `pending`
  while the acquisition is in flight, `unavailable` when the process holds no
  runtime for the Project or it is closing, `expired` for a terminal Project
  and `missing` for an unknown one.
- Terminating a Thread needs no runtime: the Thread and its subtree go through
  `cancelling -> cancelled` durably, so it can be deleted without prompting
  first. Terminating a Project without a runtime loads it and ends it.
- Every acquisition writes the Git credentials the configuration in force
  names into the sandbox (see
  [Git and GitHub inside the sandbox](#git-and-github-inside-the-sandbox)),
  then validates each Thread's working directory in one probe; a directory
  missing from the sandbox is reset to the workspace root, and a probe that
  cannot run keeps every directory (see
  [the Thread working directory](#the-thread-working-directory)).
- Each Project records the runtime process that holds it. While a draining
  generation of bundles still holds a Project, the active one waits for its
  release before it brings the Project back; generations are described in
  [Projects and Threads](../../../docs/features/projects-and-threads.md).

## REST API

> Slice S69 deleted `transport`'s REST routes and Socket.IO namespaces and
> `screen-relay`'s kernel mount: the host serves the `doric.api.*` services
> through the gateway, and `screen-relay` serves `/screen/` on its own
> listener behind it. This section and [Socket.IO](#socketio) record the
> removed surface; its refusal codes and messages are those the `doric.api.*`
> operations still answer
> ([`transport` README](../../../bundles/foundation/transport/README.md#rest-and-socketio-removed-slice-s69)).

The [`transport`](../../../bundles/foundation/transport/README.md) bundle
served the REST API on the host's shared Express app, and the
[`screen-relay`](../../../bundles/features/screen-relay/README.md) bundle added
one relayed path tree to the same app; no other bundle and nothing in the
kernel registered an HTTP route. Since S69 `transport` serves the
`doric.api.*` services from its process entry
([`main.ts`](../../../bundles/foundation/transport/src/host/main.ts)) and
`screen-relay` serves `/screen/` from its own
([`main.ts`](../../../bundles/features/screen-relay/src/host/main.ts)). Neither
the routes nor the services carry authentication: who can reach the port is
the only control
([`operations/credentials.ts`](../../../bundles/foundation/transport/src/host/api/operations/credentials.ts)).
The routes call the contracts of the bundles that own each resource, and
those bundles' READMEs describe the behavior behind each answer: the
[`runtime`](../../../bundles/runtime/runtime/README.md) for Projects, Threads,
prompts and replay, [`files`](../../../bundles/features/files/README.md) and
[`git`](../../../bundles/features/git/README.md) for workspace reads,
[`terminal`](../../../bundles/features/terminal/README.md),
[`resources`](../../../bundles/features/resources/README.md),
[`usage`](../../../bundles/features/usage/README.md) and
[`host-config`](../../../bundles/foundation/host-config/README.md).

### Routes

Every path is served at the root of the host's port (default `3000`). A
Project, Thread or credential `:id`, a `:promptId` and the page cursors are
UUIDs
([`api/input.ts`](../../../bundles/foundation/transport/src/host/api/input.ts));
a terminal `:id` and a VM `:id` are opaque strings whose form no route checks
([`operations/terminals.ts`](../../../bundles/foundation/transport/src/host/api/operations/terminals.ts),
[`operations/host.ts`](../../../bundles/foundation/transport/src/host/api/operations/host.ts)).

Configuration, credentials, providers, tools and the host machine
([`operations/config.ts`](../../../bundles/foundation/transport/src/host/api/operations/config.ts),
[`operations/credentials.ts`](../../../bundles/foundation/transport/src/host/api/operations/credentials.ts),
[`operations/providers.ts`](../../../bundles/foundation/transport/src/host/api/operations/providers.ts),
[`operations/host.ts`](../../../bundles/foundation/transport/src/host/api/operations/host.ts),
[`operations/host.ts`](../../../bundles/foundation/transport/src/host/api/operations/host.ts),
[`operations/host.ts`](../../../bundles/foundation/transport/src/host/api/operations/host.ts)):

| Method | Path                | Payload                                              | Success answer                               |
| ------ | ------------------- | ---------------------------------------------------- | -------------------------------------------- |
| GET    | `/config`           | —                                                    | 200 `{ configuration, revision, updatedAt }` |
| PUT    | `/config`           | body: the `configuration` object                     | 200 `{ configuration, revision, updatedAt }` |
| GET    | `/credentials`      | —                                                    | 200 array of credential descriptions         |
| POST   | `/credentials`      | body: `{ kind, name, …fields }`                      | 201 credential description                   |
| PATCH  | `/credentials/:id`  | body: `{ name?, username?, email?, secret?, kind? }` | 200 credential description                   |
| DELETE | `/credentials/:id`  | —                                                    | 204                                          |
| GET    | `/providers/kinds`  | —                                                    | 200 `{ kinds }`                              |
| POST   | `/providers/models` | body: `{ kind, configuration }`                      | 200 `{ models }`                             |
| GET    | `/tools`            | —                                                    | 200 `{ tools }`                              |
| GET    | `/resources`        | —                                                    | 200 host resources                           |
| GET    | `/vms`              | —                                                    | 200 array of `{ id, provider }`              |
| GET    | `/vms/:id/ssh`      | `:id` is a VM id (any string)                        | 200 `{ vm, projectId, ssh }`                 |

Projects and their workspace
([`operations/projects.ts`](../../../bundles/foundation/transport/src/host/api/operations/projects.ts),
[`operations/terminals.ts`](../../../bundles/foundation/transport/src/host/api/operations/terminals.ts)):

| Method | Path                          | Payload                                       | Success answer                                     |
| ------ | ----------------------------- | --------------------------------------------- | -------------------------------------------------- |
| POST   | `/projects`                   | body: `{ name }`                              | 202 Project plus `ssh.href`                        |
| GET    | `/projects`                   | query: `limit?`, `cursor?`                    | 200 page of Projects                               |
| GET    | `/projects/:id`               | —                                             | 200 Project                                        |
| PATCH  | `/projects/:id`               | body: `{ name }`                              | 200 Project                                        |
| PATCH  | `/projects/:id/color`         | body: `{ color }`                             | 200 Project                                        |
| POST   | `/projects/:id/threads`       | body: `{ name, parentThreadId? }`             | 201 Thread                                         |
| GET    | `/projects/:id/threads`       | query: `limit?`, `cursor?`, `parentThreadId?` | 200 page of Threads                                |
| GET    | `/projects/:id/ssh`           | —                                             | 200 SSH access, or 202 while pending               |
| GET    | `/projects/:id/files`         | query: `path?`                                | 200 `{ path, entries }`, or 202                    |
| GET    | `/projects/:id/tree`          | query: `path?`                                | 200 `{ path, entries }`, or 202                    |
| GET    | `/projects/:id/files/content` | query: `path`                                 | 200 `{ path, content, truncated, binary }`, or 202 |
| GET    | `/projects/:id/diff`          | query: `path?`                                | 200 `{ path?, repositories }`, or 202              |
| GET    | `/projects/:id/changes`       | query: `path?`                                | 200 `{ path?, repositories }`, or 202              |
| GET    | `/projects/:id/files/diff`    | query: `repository`, `path`                   | 200 file diff, or 202                              |
| GET    | `/projects/:id/resources`     | —                                             | 200 sandbox resources, or 202                      |
| GET    | `/projects/:id/terminals`     | —                                             | 200 `{ items }`                                    |
| POST   | `/projects/:id/terminate`     | —                                             | 200 Project                                        |
| DELETE | `/projects/:id`               | —                                             | 204                                                |

Threads
([`operations/threads.ts`](../../../bundles/foundation/transport/src/host/api/operations/threads.ts),
[`operations/terminals.ts`](../../../bundles/foundation/transport/src/host/api/operations/terminals.ts)):

| Method | Path                           | Payload                                               | Success answer                                                     |
| ------ | ------------------------------ | ----------------------------------------------------- | ------------------------------------------------------------------ |
| GET    | `/threads/:id`                 | —                                                     | 200 Thread                                                         |
| PATCH  | `/threads/:id`                 | body: `{ name?, cwd?, providerId?, model?, effort? }` | 200 Thread                                                         |
| GET    | `/threads/:id/git`             | —                                                     | 200 Git summary, or `{ status }`                                   |
| GET    | `/threads/:id/branches`        | —                                                     | 200 `{ branches, blocked? }`, or `{ status }`                      |
| POST   | `/threads/:id/branches`        | body: `{ branch, cwd }`                               | 200 `{ branches, blocked? }`                                       |
| POST   | `/threads/:id/prompt`          | body: `{ prompt }`                                    | 202 `{ promptId }`                                                 |
| POST   | `/threads/:id/steer`           | body: `{ prompt, promptId, interrupt? }`              | 202 `{ status, promptId }`                                         |
| POST   | `/threads/:id/resume`          | body: `{ promptId }`                                  | 202 Thread                                                         |
| POST   | `/threads/:id/rewind`          | body: `{ promptId, prompt }`                          | 202 `{ promptId }`                                                 |
| POST   | `/threads/:id/compact`         | —                                                     | 200 `{ status, condensedMessages, retainedMessages, tokensFreed }` |
| POST   | `/threads/:id/interrupt`       | body: `{ promptId }`                                  | 200 `{ status: 'interrupted' }`                                    |
| GET    | `/threads/:id/events`          | query: `afterSequence?`                               | 200 `{ events, lastSequence }`                                     |
| GET    | `/threads/:id/usage`           | —                                                     | 200 Thread usage                                                   |
| GET    | `/threads/:id/queue`           | —                                                     | 200 queue snapshot                                                 |
| POST   | `/threads/:id/queue/resume`    | —                                                     | 200 Thread                                                         |
| GET    | `/threads/:id/queue/:promptId` | —                                                     | 200 `{ promptId, text, revision, editable }`                       |
| PATCH  | `/threads/:id/queue/:promptId` | body: `{ text, revision }`                            | 200 `{ promptId, text, revision, editable }`                       |
| DELETE | `/threads/:id/queue/:promptId` | —                                                     | 204                                                                |
| POST   | `/threads/:id/terminals`       | body: `{ cols?, rows? }`                              | 201 terminal session                                               |
| POST   | `/threads/:id/terminate`       | —                                                     | 200 Thread                                                         |
| DELETE | `/threads/:id`                 | —                                                     | 204                                                                |

Terminals
([`operations/terminals.ts`](../../../bundles/foundation/transport/src/host/api/operations/terminals.ts)):

| Method | Path                    | Payload                         | Success answer        |
| ------ | ----------------------- | ------------------------------- | --------------------- |
| GET    | `/terminals/:id`        | query: `after?` (output offset) | 200 terminal snapshot |
| POST   | `/terminals/:id/input`  | body: `{ data }`                | 204                   |
| POST   | `/terminals/:id/resize` | body: `{ cols, rows }`          | 204                   |
| DELETE | `/terminals/:id`        | —                               | 204                   |

The screen relay
([`screen-relay/src/host/relay.ts`](../../../bundles/features/screen-relay/src/host/relay.ts)):

| Method | Path                     | Payload           | Success answer                  |
| ------ | ------------------------ | ----------------- | ------------------------------- |
| any    | `/screen/<token>/<path>` | relayed unchanged | the screen session's own answer |

### Conventions

- **Bodies.** A body is JSON, parsed by `express.json()` with its defaults
  (100 KB). A body that is not valid JSON, or one over that size, answers
  `500 internal_error`; a request without a JSON content type reaches its
  route with no body
  ([`process/service.ts`](../../../bundles/foundation/transport/src/host/process/service.ts),
  [`api/answer.ts`](../../../bundles/foundation/transport/src/host/api/answer.ts)).
  Every body schema is strict: an unknown key answers the route's `422`.
- **Errors.** A refusal answers `{ error: { code, message } }`. An unexpected
  failure of any route answers `500 { error: { code: 'internal_error',
message: 'The request could not be completed.' } }` and never carries the
  cause ([`api/answer.ts`](../../../bundles/foundation/transport/src/host/api/answer.ts)).
  A path no route serves answers Express's own `404` page.
- **IDs.** A Project, Thread or credential `:id` that is not a UUID answers
  `400 invalid_project_id`, `invalid_thread_id` or `invalid_credential_id`; a
  well-formed one that names nothing answers `404 <kind>_not_found` with
  `The <kind> was not found.`. A lifecycle conflict answers
  `409 <kind>_<reason>` with `The <kind> cannot perform this operation.`,
  except `<kind>_storage_low`, whose message is `Execution paused: storage is
low or unavailable. Free disk space above 10% and resume the queue.`
  ([`api/input.ts`](../../../bundles/foundation/transport/src/host/api/input.ts),
  [`contracts/rest-errors.ts`](../../../bundles/runtime/runtime/src/contracts/rest-errors.ts),
  [`contracts/model.ts`](../../../bundles/runtime/runtime/src/contracts/model.ts)).
  `GET /projects/:id/terminals` and `POST /threads/:id/terminals` are served
  by the terminal router, mounted before the Project and Thread routers, and
  do not test the form of `:id`
  ([`process/service.ts`](../../../bundles/foundation/transport/src/host/process/service.ts)).
- **Pages.** `GET /projects` and `GET /projects/:id/threads` answer
  `{ items, nextCursor? }`, newest first. `limit` is 1–100 (default 50), and
  `cursor` is the id of the last item of the previous page; an invalid
  `limit` or `cursor` answers `400 invalid_page`, and a cursor that names no
  item of that list answers an empty page. Without `parentThreadId`, the
  Threads page holds every Thread of the Project, children included; with
  it, only the direct children of that Thread, and a cursor naming a Thread
  with another parent answers an empty page. Page size does not limit how
  many Projects or Threads exist
  ([`api/input.ts`](../../../bundles/foundation/transport/src/host/api/input.ts),
  [`store/projects.ts`](../../../bundles/runtime/runtime/src/host/store/projects.ts),
  [`store/threads.ts`](../../../bundles/runtime/runtime/src/host/store/threads.ts)).
- **Names.** A Project or Thread name is trimmed, contains no NUL, and has 1–80
  Unicode characters
  ([`contracts/model.ts`](../../../bundles/runtime/runtime/src/contracts/model.ts)).
- **Records.** A Project is `{ id, name, color?, state, configRevision,
errorCode?, createdAt, updatedAt, startedAt?, finishedAt? }`. A Thread is
  `{ id, projectId, parentThreadId?, origin?, name, state, lastSequence,
queuePaused?, cwd, cwdRepo?, activePromptId?, executionStartedAt?,
lastExecutionMs?, errorCode?, createdAt, updatedAt, startedAt?,
finishedAt?, result?, agent?, model?, effort?, providerId?, archivedAt?,
pinned? }`, where `origin` is `user` or `agent`, `result` is
  `{ status, text, promptId, at }` of its latest finished prompt, and `agent`
  is `{ name, source }`. `result.text` is the agent's final answer when the
  prompt completes. Otherwise it is a fixed message: `The prompt failed.`,
  `The prompt was cancelled.`, `The prompt was interrupted.`,
  `Thread persistence failed.`, or `The project is unavailable.` for a queued
  prompt when its Project fails; it is empty for a prompt removed from the
  queue
  ([`runner.ts`](../../../bundles/runtime/runtime/src/host/domain/runner.ts)).
  Apart from `result.text`, neither record carries message history, prompt text, a
  credential or an SSH key
  ([`contracts/model.ts`](../../../bundles/runtime/runtime/src/contracts/model.ts)).
  The states are listed under
  [Project and Thread lifecycle](#project-and-thread-lifecycle).
- **Caching.** Every answer of the REST routes carries
  `Cache-Control: no-store`: the terminal router, mounted first at the root,
  sets it on every request that passes through it
  ([`operations/terminals.ts`](../../../bundles/foundation/transport/src/host/api/operations/terminals.ts),
  [`process/service.ts`](../../../bundles/foundation/transport/src/host/process/service.ts)).
- **Answers grow.** An answer may gain optional fields. A client ignores the
  fields it does not know.

### Configuration and providers

`GET /config` answers `{ configuration, revision, updatedAt }`: the active
configuration, the revision it is stored under, and when it was stored
([`config/service.ts`](../../../bundles/foundation/host-config/src/host/config/service.ts),
[`config/schema.ts`](../../../bundles/foundation/host-config/src/host/config/schema.ts)).
The `configuration` object holds no secret: a provider names the `API_TOKEN`
credential it authenticates with, and `gitCredentialId` /
`githubCredentialId` name the `GIT` identity and the `API_TOKEN` GitHub uses.
Its keys are `providers` (at least one `{ id, kind, configuration, models? }`,
each model `{ name, reasonings?, defaultEffort?, mandatory? }`), `models`
(`{ execution: { providerId, model, effort? } }`), `execution`
(`{ maxTurns, maxToolResultChars?, contextCompaction? }`), and the optional
`tools`, `gitCredentialId`, `githubCredentialId`, `profile` and `threads`.
[Configuration](#configuration) describes what each one sets.

`PUT /config` takes the `configuration` object as its whole body and replaces
the active one. It answers the stored `{ configuration, revision, updatedAt }`,
so the `configuration` it answers is a body it accepts. Replacements run one
at a time, in request order
([`operations/config.ts`](../../../bundles/foundation/transport/src/host/api/operations/config.ts),
[`config/service.ts`](../../../bundles/foundation/host-config/src/host/config/service.ts)):

1. A body the schema refuses, an unknown key included, answers
   `422 invalid_config` with `The Doric configuration is invalid.`.
2. A reference to a credential that is not stored or is of the wrong kind,
   and a value a loaded tool requires but the body leaves out, answer
   `422 invalid_config` with a message naming the fault.
3. Each provider that lists models has its kind's catalog read: each listed
   model takes the reasoning efforts, the default effort and the mandatory
   flag the catalog gives it, and a model the catalog does not name takes
   none. A provider whose kind sets `modelsFromCatalog` is read even with no
   models, and its list becomes every model the catalog lists, in the
   catalog's order. A catalog that cannot be read leaves that provider as it
   was, so an unreachable endpoint never costs the configuration its model
   list. The execution effort then resolves to the one its model starts at,
   or is dropped when that model lists none
   ([`models/catalog.ts`](../../../bundles/foundation/core/src/host/models/catalog.ts)).
4. The providers are built before anything is stored, then the configuration
   is stored and activated. Any failure from here answers
   `503 configuration_rejected` with `The Doric configuration could not be
activated.`, and the configuration in force stays.

A configuration saved here reaches the next prompt of any Project, including
one that is already running.

`GET /providers/kinds` answers `{ kinds }`: the provider kinds a provider
bundle registers and advertises, as `models/v1` lists them
([`operations/providers.ts`](../../../bundles/foundation/transport/src/host/api/operations/providers.ts),
[`models/service.ts`](../../../bundles/foundation/core/src/host/models/service.ts),
[`basic/models.ts`](../../../packages/bundle/src/contracts/basic/models.ts)).
A registered kind that is not advertised, such as `codex`
([`codex/src/host/kind.ts`](../../../bundles/providers/codex/src/host/kind.ts)),
is absent from the list and still accepted: `POST /providers/models` looks a
kind up among every registered kind, and `PUT /config` accepts any kind the
provider catalog knows
([`config/schema.ts`](../../../bundles/foundation/host-config/src/host/config/schema.ts)).
Each kind is `{ id, label, description, fields, lists, modelsFromCatalog?,
site? }`:

- each field is `{ key, label, kind, required, description?, placeholder?,
options?, advanced? }`, with `kind` one of `text`, `url`, `number`, `enum`
  and `secret`;
- `lists` names what the kind keeps per provider: `models`, `reasonings`, or
  both;
- `modelsFromCatalog: true` marks a kind whose model list is its live
  catalog;
- `site` is `{ url, label }`: the `https:` page a client may link to, with the
  link's label. It is absent when the kind has none.

`POST /providers/models` asks what a draft provider's endpoint serves, before
the provider is saved. The body is `{ kind, configuration }`, where
`configuration` maps the kind's field keys to strings. It answers
`{ models }`, each `{ id, name?, reasonings, parameters, defaultEffort?,
mandatory }`: the model's reasoning efforts, the request parameters it
advertises, the effort it names as its default, and whether it pins reasoning
on ([`operations/providers.ts`](../../../bundles/foundation/transport/src/host/api/operations/providers.ts),
[`basic/models.ts`](../../../packages/bundle/src/contracts/basic/models.ts)).

- `422 invalid_provider` (`The provider values are invalid.`): the body is
  malformed, the kind is unknown, a key is not a field of the kind, a value
  is empty, a required field is missing, or a value does not fit its field
  (`url` starts with `http://` or `https://`, `number` is finite, `enum` is
  one of `options`, `secret` is a UUID). Only the form of a `secret` value is
  checked: a UUID that names no credential passes, and the catalog is then
  read without a secret
  ([`models/service.ts`](../../../bundles/foundation/core/src/host/models/service.ts)).
- `502 model_catalog_unreadable` (`The provider model catalog could not be
read.`): the kind has no catalog, or the read failed.

### Credentials

`/credentials` owns the credential store
([`operations/credentials.ts`](../../../bundles/foundation/transport/src/host/api/operations/credentials.ts),
[`secrets/service.ts`](../../../bundles/foundation/core/src/host/secrets/service.ts),
[`basic/secrets.ts`](../../../packages/bundle/src/contracts/basic/secrets.ts)).
A credential description is `{ id, kind, name, username?, email?, hasSecret }`
and never carries the secret.

- **Kinds.** A kind fixes the fields a credential carries: `API_TOKEN` takes
  `secret`, `USERNAME_PASSWORD` takes `username` and `secret`, and `GIT`,
  which the `git` bundle registers, takes `username` and `email`
  ([`git/src/host/credentials.ts`](../../../bundles/features/git/src/host/credentials.ts)).
  A kind name is 2–32 characters of `A–Z`, `0–9` and `_`, starting with a
  letter.
- **Limits.** `name` and `username` are trimmed and 1–128 characters; `email`
  is an address of at most 256 characters; `secret` is 1–512 characters
  without a line break.
- **POST** takes `{ kind, name }` and the kind's fields. A body that breaks a
  limit, names a kind nothing registered, misses a field the kind requires,
  or carries a field it does not take answers `422 invalid_credential` (`The
credential does not match its kind.`).
- **PATCH** takes any of `name`, `username`, `email`, `secret` and `kind`.
  `name` and `kind` take a string only (`null` answers
  `422 invalid_credential`). `username`, `email` and `secret` also take
  `null` or `''`: an absent or `null` field keeps the stored value, and a
  string, `''` included, replaces it
  ([`secrets/service.ts`](../../../bundles/foundation/core/src/host/secrets/service.ts)).
  `''` reaches storage as an empty value — an empty `username` or `email`
  column, a sealed empty `secret`, which needs `DORIC_CREDENTIAL_KEY` like
  any secret — and counts as present for the kind's field rule, so `''` on a
  field the kind does not take answers `422 invalid_credential`
  ([`secrets/records.ts`](../../../bundles/foundation/core/src/host/secrets/records.ts)).
  A client sees it as cleared: the description omits an empty `username` or
  `email` and answers `hasSecret: false` for an empty secret
  ([`secrets/cache.ts`](../../../bundles/foundation/core/src/host/secrets/cache.ts)).
  A `kind` nothing registers answers `422 invalid_credential` first; a
  registered `kind` other than the stored one answers
  `409 credential_kind_immutable`; a result that no longer fits the kind
  answers `422 invalid_credential`.
- A `422 invalid_credential` the secrets contract raises (a field rule or an
  unknown kind it finds) carries that contract's message, such as `A GIT
credential requires username, email and carries no other field.`, instead
  of `The credential does not match its kind.`
  ([`operations/credentials.ts`](../../../bundles/foundation/transport/src/host/api/operations/credentials.ts),
  [`basic/secrets.ts`](../../../packages/bundle/src/contracts/basic/secrets.ts)).
- A `name` already used by a credential of the same kind answers
  `409 credential_name_taken`
  ([`secrets/records.ts`](../../../bundles/foundation/core/src/host/secrets/records.ts)).
- **DELETE** of a credential a provider or the configuration names answers
  `409 credential_referenced`; the reference check runs before the store is
  touched.
- A write of a secret while `DORIC_CREDENTIAL_KEY` is not configured answers
  `503 credential_storage_unavailable` (`The host cannot store credential
secrets.`). [Persistence and security](#persistence-and-security) describes
  how secrets are sealed.

### Tools, resources and VMs

- `GET /tools` answers `{ tools }`, one `{ name, description?, settings }` per
  tool the active bundle generation exposes; `settings` lists the
  configuration fields the tool declares, each `{ key, label, kind, required,
description?, placeholder?, default?, options?, advanced? }`. The read runs
  no tool
  ([`operations/host.ts`](../../../bundles/foundation/transport/src/host/api/operations/host.ts),
  [`types/tool.ts`](../../../packages/tool/src/lib/types/tool.ts)).
- `GET /resources` reads the machine the host runs on and needs no Project:
  `{ at, cpuCount, cpuPercent?, loadAverage?, memoryTotalBytes,
memoryUsedBytes, uptimeSeconds }`. `cpuPercent` is absent on the first
  reading of the process
  ([`operations/host.ts`](../../../bundles/foundation/transport/src/host/api/operations/host.ts),
  [`resources/src/contracts/index.ts`](../../../bundles/features/resources/src/contracts/index.ts)).
- `GET /vms` answers the machines the sandbox provider runs, each
  `{ id, provider }` with `provider` `docker` or `firecracker`.
  `GET /vms/:id/ssh` answers `{ vm, projectId, ssh }`, where `ssh` is
  `{ host, port, username: 'root', privateKey, knownHosts,
hostKeyFingerprint }`; an unknown VM answers `404 vm_not_found`, and a VM
  without SSH access `409 vm_ssh_unavailable`
  ([`operations/host.ts`](../../../bundles/foundation/transport/src/host/api/operations/host.ts),
  [`contracts/sandbox.ts`](../../../bundles/runtime/runtime/src/contracts/sandbox.ts),
  [`contracts/runtime.ts`](../../../bundles/runtime/runtime/src/contracts/runtime.ts),
  [`types/sandbox.ts`](../../../packages/sandbox/src/lib/types/sandbox.ts)).

### Create and converse

```sh
curl -X POST -H 'content-type: application/json' \
  -d '{"name":"Repository work"}' \
  http://127.0.0.1:3000/projects
# Use the returned Project id:
curl -X POST -H 'content-type: application/json' \
  -d '{"name":"Inspect tests"}' \
  http://127.0.0.1:3000/projects/PROJECT_ID/threads
# For a child, also supply "parentThreadId":"PARENT_THREAD_ID".
curl -X PATCH -H 'content-type: application/json' \
  -d '{"name":"Renamed project"}' \
  http://127.0.0.1:3000/projects/PROJECT_ID
curl -X PATCH -H 'content-type: application/json' \
  -d '{"name":"Renamed thread"}' \
  http://127.0.0.1:3000/threads/THREAD_ID
curl -X POST -H 'content-type: application/json' \
  -d '{"prompt":"Inspect the repository and run focused tests."}' \
  http://127.0.0.1:3000/threads/THREAD_ID/prompt
curl -X POST -H 'content-type: application/json' \
  -d '{"promptId":"PROMPT_ID","prompt":"Inspect only the host tests."}' \
  http://127.0.0.1:3000/threads/THREAD_ID/rewind
curl -X POST -H 'content-type: application/json' \
  -d '{"promptId":"PROMPT_ID"}' \
  http://127.0.0.1:3000/threads/THREAD_ID/interrupt
curl -X POST -H 'content-type: application/json' \
  -d '{"promptId":"PROMPT_ID"}' \
  http://127.0.0.1:3000/threads/THREAD_ID/resume
curl -X POST http://127.0.0.1:3000/projects/PROJECT_ID/terminate
```

### Request rules

Each route turns the runtime's outcome into an answer as below
([`operations/projects.ts`](../../../bundles/foundation/transport/src/host/api/operations/projects.ts),
[`operations/threads.ts`](../../../bundles/foundation/transport/src/host/api/operations/threads.ts),
[`contracts/rest-errors.ts`](../../../bundles/runtime/runtime/src/contracts/rest-errors.ts));
the runtime's side of each outcome is in
[`domain/service.ts`](../../../bundles/runtime/runtime/src/host/domain/service.ts)
and [`domain/runner.ts`](../../../bundles/runtime/runtime/src/host/domain/runner.ts).

- **Project creation** takes `{ name }` (`422 invalid_project` otherwise)
  and answers `202` with the Project plus
  `ssh: { href: '/projects/<id>/ssh' }`. The host marks the Project with a
  random color of the palette `red`, `orange`, `amber`, `green`, `teal`,
  `blue`, `violet`, `pink`, and starts acquiring its sandbox
  ([`domain/colors.ts`](../../../bundles/runtime/runtime/src/host/domain/colors.ts)).
- **Project PATCH** takes `{ name }` only (`422 invalid_project` otherwise);
  **color** takes `{ color }`, a palette color or `null`
  (`422 invalid_project_color` otherwise). Both answer the Project.
- **Project terminate** answers the Project. **Project DELETE** answers `204`,
  or `409 project_active` while the Project or one of its Threads is not
  terminal.
- **Thread creation** takes `{ name, parentThreadId? }`
  (`422 invalid_thread` otherwise) and answers `201` with the Thread. A child
  starts in its parent's working directory. A top-level Thread copies the
  workspace default execution and a child its parent's; when the
  configuration cannot be read, creation answers `500 internal_error` and
  creates nothing. A missing Project answers `404 project_not_found`; a
  Project the host holds no runtime for, or one that is closing, answers
  `409 thread_inactive`. A `parentThreadId` that names no Thread of the
  Project, or names a child Thread, answers `409 thread_invalid_parent`: a
  Thread created over REST hangs off a top-level Thread.
- **Thread PATCH** takes `name`, `cwd`, an execution (`providerId` and
  `model`, optional `effort`), or any combination. `providerId` (1–128
  characters) and `model` (1–512) come together, and `effort` (`none`,
  `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) only with them; any
  other body answers `422 invalid_thread` with `A Thread name, a working
directory, an execution (providerId and model, with an optional effort), or
a combination is required.`. The changes apply in the order name, `cwd`,
  execution, and a change that applied stays when a later one is refused.
  `cwd` is described under
  [The Thread working directory](#the-thread-working-directory). The
  execution is checked against the configuration — the provider must be
  configured, the model listed for it, and the effort one the model takes —
  and then `models/v1.resolve` must accept it
  ([`domain/execution.ts`](../../../bundles/runtime/runtime/src/host/domain/execution.ts)).
  A refusal answers `422 invalid_execution` with `The provider is not
configured.`, `The model is not available on this provider.` or `This model
does not support that effort.`, or with the message `models/v1.resolve`
  rejected with. A valid execution is stored on the Thread as `providerId`,
  `model` and `effort` and applies from its next run.
- **Thread archive.** A Thread may carry `archivedAt` and `pinned`; no REST
  route sets them (the desktop sets them through `runtime.threads/v1`).
- **Thread terminate** cancels the Thread's subtree and answers the Thread.
  **Thread DELETE** deletes the Thread's subtree and answers `204`, or
  `409 thread_active` while a Thread of the subtree is not terminal. On a
  Thread an agent opened that is not archived, the runtime deletes nothing
  and the route answers `204`.
- **Prompt** takes only a non-empty `prompt` (`422 invalid_prompt`, `Only a
non-empty prompt is accepted.`) and answers `202 { promptId }`. It brings
  the Project's sandbox back first when the host holds none. Every refusal
  other than a missing Thread — a terminal or closing Thread, a Project that
  cannot run, or a Thread an agent opened — answers `409 thread_inactive`.
  A caller cannot set the input's origin or its correlation: the input is
  always the reader's.
- **Steer** takes `{ prompt, promptId, interrupt? }` (`422 invalid_steer`
  otherwise) and answers `202 { status, promptId }` with the new input's id.
  `status` is `steered` when `promptId` names the prompt the Thread is
  running; the run reads the steer at its next safe point, and with
  `interrupt: true` the running step is aborted so the run turns to the steer
  at once. It is `queued` when that prompt is not running, the queue is
  stopped, or the Thread is stopping or pausing; the steer then joins the
  back of the queue like an ordinary prompt. When the run ends while the
  steer is being accepted, the steer waits at the front of the queue
  instead. Refusals answer as a prompt's do.
- **Rewind** takes `{ promptId, prompt }` (`422 invalid_rewind` otherwise)
  and answers `202 { promptId }` like a prompt. The runtime truncates the
  Thread's event log at the first event of the named prompt, has the executor
  cut the provider-ready history at the same turn, appends one
  `history.truncated` event, and accepts the edited text as a new reader
  input
  ([`store/threads.ts`](../../../bundles/runtime/runtime/src/host/store/threads.ts)).
  A Thread that is running or has queued input answers `409 thread_busy`
  (`The Thread is running or has queued input and cannot be rewound.`), so
  queued work never runs on truncated history; a prompt the log does not
  hold, or one the executor cannot rewind to, answers `404 prompt_not_found`;
  a terminal or closing Thread, a Project without a runtime, and a Thread an
  agent opened answer `409 thread_inactive`.
- **Interrupt** takes `{ promptId }` (`422 invalid_interrupt` otherwise) and
  answers `200 { status: 'interrupted' }`, also when the Thread is already
  stopped. `promptId` must be a UUID but names nothing: any UUID stops the
  Thread's queue and aborts whatever prompt it is running
  ([`domain/service.ts`](../../../bundles/runtime/runtime/src/host/domain/service.ts)); [Stop, rewind, terminate, delete](#stop-rewind-terminate-delete)
  describes the effect. A Thread that is closing, terminal, or has no runtime
  answers `409 thread_inactive`.
- **Resume** takes `{ promptId }` (`422 invalid_resume` otherwise) and
  answers `202` with the Thread. It takes up that one prompt no run has
  finished, bringing the Project's sandbox back when the host holds none, and
  records the next `prompt.resumed` attempt; on a stopped queue it reopens
  the queue with that prompt first. A prompt the Thread has not left
  unfinished answers `404 prompt_not_found`, one it already holds running
  `409 thread_busy`, a terminal Thread or a Project that cannot run
  `409 thread_inactive`, and low storage `409 thread_storage_low`.
- **Compact** condenses an idle Thread's context on demand and answers
  `200 { status: 'compacted', condensedMessages, retainedMessages,
tokensFreed }`. A running or queued Thread answers `409 thread_busy`; a
  refusal answers `409 compaction_refused` with `Context compaction is
disabled in the settings.`, `This Thread has no conversation to compact
yet.` or `Nothing condenses here: the recent conversation is already the
smallest safe span.`; a failed attempt answers `502 compaction_failed` with
  its code (`summarizer_failed` or `unsafe_boundary`) in the message; a
  history the executor cannot read answers `409 thread_not_supported`; a
  terminal or closing Thread answers `409 thread_inactive`.
- **SSH.** `GET /projects/:id/ssh` answers
  `{ status: 'ready', vmId, ssh, href }`, where `ssh` is the access
  `GET /vms/:id/ssh` describes and `href` is `/vms/<vmId>/ssh`. While the
  sandbox is pending it answers `202 { status: 'pending' }` with
  `Retry-After: 1`; an expired lease answers `410 project_ssh_expired`, and
  any other state `409 project_ssh_unavailable`.
- **Usage.** `GET /threads/:id/usage` answers `{ context?, total, threads }`:
  `total` and each entry of `threads` count `calls`, `unpricedCalls`, `cost`,
  `inputTokens`, `outputTokens`, `cachedInputTokens` and `reasoningTokens`,
  each entry naming its `threadId`, `name` and `parentThreadId?`; `context`
  is `{ model, providerId?, contextWindowSource?, contextWindow?,
inputTokens? }`, the context window filled from the model catalog when it
  knows the model
  ([`usage/src/contracts/index.ts`](../../../bundles/features/usage/src/contracts/index.ts),
  [`contracts/model.ts`](../../../bundles/runtime/runtime/src/contracts/model.ts)).

### Workspace reads

`GET /projects/:id/files`, `/tree`, `/files/content`, `/diff`, `/changes`,
`/files/diff` and `/resources` read the Project's sandbox on its current
lease and never acquire one. They share the lease answers:
`202 { status: 'pending' }` with `Retry-After: 1` while the environment is
pending, `410 project_files_expired` when the lease expired, and
`409 project_files_unavailable` otherwise
([`operations/projects.ts`](../../../bundles/foundation/transport/src/host/api/operations/projects.ts),
[`files/src/host/reads.ts`](../../../bundles/features/files/src/host/reads.ts)).

- A `path` is at most 4096 characters without NUL, relative to the workspace
  root. One that escapes the workspace, or is malformed, answers
  `422 invalid_project_path`; a missing path answers
  `404 project_path_not_found`; a path of the wrong type answers
  `422 invalid_project_path`. The wrong-type message is `The Project path is
not a directory.` on `/files` and `/tree`, `The Project path is not a
readable file.` on `/files/content`, `The Project path is invalid.` on
  `/diff`, `The Project path cannot be read.` on `/changes` (its `404` too),
  and `The changed file cannot be read.` on `/files/diff` (its `404` too).
- `/files` lists one directory level and `/tree` the whole tree below the
  path, each as `{ path, entries }`; an entry is `{ name, path, type, size? }`,
  and a tree entry of a directory adds its `children`
  ([`types/files.ts`](../../../packages/sandbox/src/lib/types/files.ts)).
- `/files/content` reads one file as UTF-8 text capped at 256 KiB
  (`CONTENT_LIMIT_BYTES`) and answers `{ path, content, truncated, binary }`;
  a binary file answers empty `content` with `binary: true`, so it is never
  rendered as mangled text
  ([`files/src/host/reads.ts`](../../../bundles/features/files/src/host/reads.ts)).
- `/diff` answers `{ path?, repositories }`, one `{ path, diff, changes }` per
  repository, where each change is `{ path, status }`. A Git diff never
  contains untracked files, so `changes` supplies them alongside `diff`.
  `/changes` answers one `{ path, changes, added, removed }` per repository,
  each change with its `status` (`added`, `modified`, `deleted`, `renamed`,
  `untracked`, `conflicted`), `originalPath?`, `staged`, `unstaged`,
  `indexStatus` and `worktreeStatus`
  ([`git/src/host/changes.ts`](../../../bundles/features/git/src/host/changes.ts),
  [`git/src/contracts/index.ts`](../../../bundles/features/git/src/contracts/index.ts),
  [`git/src/contracts/reads.ts`](../../../bundles/features/git/src/contracts/reads.ts)).
- A `path` on `/diff` and `/changes` also scopes discovery: the repositories
  read are the ones that path belongs to or holds, which is how one Thread
  reads the changes of its own working directory. Discovery stops at each
  repository boundary, so a nested repository is left to the outer one.
- `/files/diff` compares one changed file, HEAD against the working tree.
  `repository` and `path` are workspace-relative, and it answers that file's
  change fields plus `{ repository, original, modified, binary, truncated }`.
- `/resources` answers the sandbox's own usage: `{ status, at, cpuPercent?,
cpuCount?, memoryUsedBytes?, memoryLimitBytes? }`, where `status` is
  `ready` or `unavailable`
  ([`resources/src/contracts/index.ts`](../../../bundles/features/resources/src/contracts/index.ts)).

### The Thread working directory

Every Thread owns a working directory inside its Project's shared sandbox. It
starts at `/workspace`, and the agent moves it with its `cwd` tool, which
applies the same rule the HTTP route does
([`domain/runner.ts`](../../../bundles/runtime/runtime/src/host/domain/runner.ts),
[`domain/cwd.ts`](../../../bundles/runtime/runtime/src/host/domain/cwd.ts)).

- `PATCH /threads/:id` takes an optional `cwd` of at most 4096 characters,
  without NUL and not blank: an absolute sandbox path, or one relative to the
  Thread's current directory the way `cd` reads it. A blank or
  whitespace-only `cwd` answers `422 invalid_thread`.
- A move that would leave the workspace root, through a symbolic link
  included, answers `400 invalid_cwd` with `The working directory must stay
inside the workspace.`; one that names nothing answers it with `No such
directory.`, and one that names a file with `The working directory must be
a directory.`. A Thread without a runtime answers `409 thread_inactive`. A
  valid move answers the updated Thread
  ([`operations/threads.ts`](../../../bundles/foundation/transport/src/host/api/operations/threads.ts)).
- The Thread record carries the directory as `cwd` plus a cheap hint as
  `cwdRepo`: absent unless the directory's own root holds a `.git` marker,
  then `github` when that repository's `origin` points at github.com and
  `git` otherwise
  ([`domain/repository-hint.ts`](../../../bundles/runtime/runtime/src/host/domain/repository-hint.ts)).
- The hint is refreshed whenever the directory moves, when one of the
  Thread's prompts settles, and when the Git summary below is read, and
  `thread:updated` is published only when it changed
  ([`domain/runner.ts`](../../../bundles/runtime/runtime/src/host/domain/runner.ts),
  [`git/src/host/commands.ts`](../../../bundles/features/git/src/host/commands.ts)).

When a Project reacquires a sandbox, every Thread whose directory is not the
workspace root is checked in one probe: a directory the sandbox no longer
holds — missing, no longer a directory, or resolving outside the root — is
reset to `/workspace` with its hint cleared, and one `thread:updated` is
published for each reset. Only an explicit negative answer resets a
directory: a probe that cannot run keeps every stored directory, because a
command that failed is not evidence that the directories are gone
([`domain/cwd.ts`](../../../bundles/runtime/runtime/src/host/domain/cwd.ts)).

`GET /threads/:id/git` answers the Git summary of the Thread's working
directory
([`git/src/host/status.ts`](../../../bundles/features/git/src/host/status.ts),
[`git/src/contracts/index.ts`](../../../bundles/features/git/src/contracts/index.ts)):

- `{ repo: false }` when the directory holds, or lies in, no repository;
- otherwise `{ repo: true, root, head, detached, unborn, upstream, ahead,
behind, dirty, conflicted, operation, worktree, shallow, stash,
submodules }`: `head` is the branch, or the short commit when HEAD is
  detached; `upstream` and `operation` may be `null`; `dirty` is
  `{ staged, modified, untracked }`; `operation` is `merge`, `rebase`,
  `cherry-pick`, `revert` or `bisect`; the rest are counts and flags.

One sandbox command reads all of it: a `git status --porcelain=v2 --branch`
document, whose headers already carry the branch, its upstream and the
ahead/behind counts, plus the labeled facts a small shell script prints
around it. While the Project's sandbox is not readable, the route still
answers `200` with `{ status: 'pending' }` or `{ status: 'unavailable' }`, so
clients can poll without treating it as an error; an unknown Thread answers
`404 thread_not_found`.

`GET /threads/:id/branches` answers the same way while the sandbox is not
readable, and otherwise `{ branches, blocked? }`: the local branches, newest
commit first, each `{ name, current, commit, subject, worktree }`, and the
sentence that says why switching is blocked, when it is
([`git/src/host/branches.ts`](../../../bundles/features/git/src/host/branches.ts),
[`git/src/host/commands.ts`](../../../bundles/features/git/src/host/commands.ts)).
`POST /threads/:id/branches` takes `{ branch, cwd }`: an existing local
branch name (1–1024 characters, no NUL, not starting with `-`) and the
working directory the client last read, under the same rule as the `cwd` of
`PATCH /threads/:id` (at most 4096 characters, no NUL, not blank). A body
that breaks either rule answers `422 invalid_branch`. `cwd` is only a guard:
the switch always runs in the Thread's own working directory
([`git/src/host/commands.ts`](../../../bundles/features/git/src/host/commands.ts)).
It is refused with `409 branch_refused` and its sentence, in this order:

1. `cwd` differs from the Thread's current working directory: `The working
directory changed. Reopen the branch picker and try again.`;
2. running work shares that repository — a Thread of the Project whose
   directory is in it and that runs a prompt or has one queued, or a terminal
   still running there that an agent opened or whose command is not `bash`:
   `Wait for active prompts and terminal commands in this worktree to finish
before switching branches.`;
3. the directory resolves outside the workspace: `The working directory must
stay inside the workspace.`;
4. it lies in no repository: `This directory is not a Git repository.`;
5. the repository root resolves outside the workspace: `The repository must
stay inside the workspace.`;
6. a Git operation or a conflict is in progress: `Finish the current Git
operation and resolve conflicts before switching branches.`;
7. the branch is not a local branch: `This local branch no longer exists.`;
8. it is checked out in another worktree: `This branch is checked out in
another worktree.`;
9. `git switch` fails: `Git could not switch branches. Commit or stash
conflicting local changes and try again.`

`GET` reports refusals 2–6 as `blocked`, the sentence of 2 taking precedence
([`git/src/host/branches.ts`](../../../bundles/features/git/src/host/branches.ts)).
Asking for the branch already checked out runs no switch and answers the
branches unchanged. Otherwise it switches without discarding changes or
creating a stash and answers the branches after the switch. A Thread without a
readable sandbox answers `409 thread_inactive`.

### The prompt queue

The queue routes
([`operations/threads.ts`](../../../bundles/foundation/transport/src/host/api/operations/threads.ts),
[`domain/service.ts`](../../../bundles/runtime/runtime/src/host/domain/service.ts),
[`domain/runner.ts`](../../../bundles/runtime/runtime/src/host/domain/runner.ts)):

- `GET /threads/:id/queue` answers a revisioned snapshot
  `{ revision, paused, stopping, current?, resumable?, items, error? }`: the
  prompt running, the prompt a stop left resumable, and the FIFO pending
  items, each `{ promptId, source, label, preview, acceptedAt, editable,
revision }` with `source.kind` one of `user`, `terminal`, `parent`,
  `result` and `bundle`. While storage is low the snapshot is `paused`, and
  `error` carries the storage message
  ([`contracts/model.ts`](../../../bundles/runtime/runtime/src/contracts/model.ts)).
- `POST /threads/:id/queue/resume` reopens a stopped queue and answers the
  Thread: it resumes the latest eligible reader-paused prompt first and then
  the FIFO. On a queue that is not stopped and not waiting on storage, it
  does nothing and answers `200` with the Thread, also while a prompt runs.
  A stopped queue whose aborted prompt still runs answers `409 thread_busy`,
  low storage `409 thread_storage_low`, and a terminal Thread or a Project
  that cannot run `409 thread_inactive`.
- `GET /threads/:id/queue/:promptId` answers `{ promptId, text, revision,
editable }`. A `:promptId` that is not a UUID answers `422 invalid_prompt`
  (`A promptId is required.`); a prompt that is no longer queued, or a Thread
  that is missing, terminal or closing, answers `404 unknown_prompt` (`This
  prompt is no longer queued.`).
- `PATCH /threads/:id/queue/:promptId` takes `{ text, revision }`
  (`422 invalid_prompt` otherwise) and answers the edited prompt with its new
  revision. Only a reader input that has never started can be edited. The
  error `code` is the outcome itself: `404 missing` or `404 unknown_prompt`
  (`This prompt is no longer available for editing. Your changes have not
been saved.`), `409 conflict` for a stale revision (`This prompt was edited
elsewhere. Your changes have not been saved.`), `409 not_editable` (`Only
your prompts that have not started can be edited. Your changes have not
been saved.`), and `409 inactive` or `409 forbidden` (a Thread an agent
  opened) with the first message.
- `DELETE /threads/:id/queue/:promptId` removes a pending input, records
  `prompt.finished` with `status: cancelled` and `reason: queue_removed`, and
  answers `204`, also for an input already removed. A `:promptId` that is not
  a UUID answers `422 invalid_prompt` (`A promptId is required.`). The input
  being executed
  answers `409 thread_busy`, an unknown one `409 thread_unknown_prompt`, a
  Thread an agent opened `409 thread_forbidden`, and a terminal or closing
  Thread `409 thread_inactive`.

### Replay

`GET /threads/:id/events?afterSequence=N` answers `{ events, lastSequence }`:
every event after the cursor, and the Thread's latest sequence
([`operations/threads.ts`](../../../bundles/foundation/transport/src/host/api/operations/threads.ts),
[`domain/service.ts`](../../../bundles/runtime/runtime/src/host/domain/service.ts)).
The cursor is exclusive and defaults to 0; one that is not a non-negative
integer answers `400 invalid_event_cursor`. Sequence numbers are contiguous
per Thread, not ordered across Threads. Each event is:

```text
{ projectId, threadId, promptId, sequence, type, event, createdAt }
```

Events are persisted before they are published. Their bodies include model
reasoning, provider replay, tool inputs and results, usage, and failures.
Credentials are redacted before persistence, and the characters PostgreSQL
refuses — U+0000 and an unpaired surrogate, which binary tool output can
carry — become U+FFFD, so a single binary match cannot fail a Thread
([`domain/serialization.ts`](../../../bundles/runtime/runtime/src/host/domain/serialization.ts),
[`store/records.ts`](../../../bundles/runtime/runtime/src/host/store/records.ts)).
Full prompt and event payloads are not operational logs.

A rewind appends one `history.truncated` event whose body is
`{ type: 'history.truncated', afterSequence }`; `afterSequence` is the
sequence of the last surviving event, or `0` when none survives. Subscribers
receive it before the replacement `prompt.accepted`. Sequence numbers are
never reused: later events continue above the marker, a replay cursor above
it skips the discarded range, and a client drops its local events above
`afterSequence`
([`store/threads.ts`](../../../bundles/runtime/runtime/src/host/store/threads.ts)).

### Terminals

The terminal sessions are the
[`terminal`](../../../bundles/features/terminal/README.md) bundle's
([`operations/terminals.ts`](../../../bundles/foundation/transport/src/host/api/operations/terminals.ts),
[`terminal/src/contracts/index.ts`](../../../bundles/features/terminal/src/contracts/index.ts)).
A session is `{ id, projectId, threadId, origin, command, cwd, startedAt,
timeoutMs, state, pty, name? }`, with `origin` `agent` or `user` and `state`
`starting`, `running` or `exited`. Terminal data is never stored in
conversation events.

- `GET /projects/:id/terminals` answers `{ items }`, the Project's sessions in
  start order. It answers `200 { items: [] }` for a Project that does not
  exist and for an `:id` that is not a UUID
  ([`terminal/src/host/registry.ts`](../../../bundles/features/terminal/src/host/registry.ts)).
- `POST /threads/:id/terminals` opens a bash PTY in the Thread's working
  directory, bringing its Project back first, and answers `201` with the
  session. `cols` and `rows` are optional integers 1–1000
  (`422 invalid_terminal` otherwise); a missing, finished or closing Thread,
  or a Project without a sandbox, answers `409 terminal_unavailable`.
- `GET /terminals/:id?after=N` answers `{ terminal, output, offset,
truncated }`: the output after the UTF-16 offset `after` (default 0), the
  offset after it, and whether the cursor is older than the retained output.
  A cursor that is not a non-negative integer answers `422 invalid_cursor`,
  and a session that does not exist, a malformed `:id` included,
  `404 terminal_missing`.
- `POST /terminals/:id/input` takes `{ data }` of at most 65536 characters
  (`422 invalid_input` otherwise); `POST /terminals/:id/resize` takes
  `{ cols, rows }`, both 1–1000 (`422 invalid_size` otherwise). Both answer
  `204`, or `404 terminal_missing` (`Terminal no longer exists.`) when the
  session has no running process.
- `DELETE /terminals/:id` stops and removes the session and answers `204`
  whether or not it existed.

### The screen relay

The `screen-relay` bundle relays every request under `/screen/<token>/` to
the upstream the `screen` bundle exposed for that session token, HTTP
requests and WebSocket upgrades alike
([`screen-relay/src/host/relay.ts`](../../../bundles/features/screen-relay/src/host/relay.ts),
[`screen-relay/src/host/part.ts`](../../../bundles/features/screen-relay/src/host/part.ts)).
The path after the token and the query reach the upstream unchanged.

- **HTTP.** The request and the upstream's answer pass with their
  hop-by-hop headers dropped, and the request's `Host` is replaced with the
  upstream's `host:port`. A path under `/screen` whose token names no
  session answers `404` with `No such screen.` (`text/plain`). The upstream
  request is aborted after 30 seconds without activity. An upstream error
  before the answer started answers `502` with `The screen upstream is
unavailable.` (`text/plain`); after the answer started, that text is
  appended to the partial answer and the answer ends.
- **Upgrades.** The handshake is sent to the upstream as a `GET` with every
  header kept except `Host`, which is replaced with the upstream's
  `host:port`, and the upstream's own handshake answer reaches the client,
  after which bytes pass both ways. An unknown token answers a raw
  `HTTP/1.1 404 Not Found` and closes the socket; an upstream that cannot be
  reached before the handshake answers a raw `HTTP/1.1 502 Bad Gateway`, and
  one that fails after it closes the socket.

Every other path is left to the REST routes, and every other upgrade to
Socket.IO.

### Command-line client

```sh
npm run doric:spawn-agent -- --url http://127.0.0.1:3000 \
  --prompt "Inspect the workspace" --terminate
```

The client creates a Project, then a Thread, submits the input, polls durable
replay every 250 ms, and prints only IDs, event metadata, and the Project SSH
URL; it fails when the prompt finishes `failed` or `cancelled` or the Thread
ends first ([`scripts/spawn-agent.mjs`](../../../scripts/spawn-agent.mjs)).
`--url` defaults to `DORIC_URL` or `http://127.0.0.1:3000`. Without
`--terminate`, the Project remains reserved; with it, the entire Project
closes after the submitted prompt ends, including any still-running
descendants. Configure `/config` and the credentials separately; the client
sends no credentials.

## Socket.IO

> Removed in slice S69 with `transport`'s `src/host/sockets/`: the `Watch`
> streams of `doric.api.status/v1`, `doric.api.projects/v1` and
> `doric.api.threads/v1` carry these events
> ([`process/watch.ts`](../../../bundles/foundation/transport/src/host/process/watch.ts)).
> What follows records the removed namespaces.

The host served Socket.IO 4 on the HTTP listener of the REST API, at the
default path `/socket.io/` ([`src/index.ts`](src/index.ts)). The
[`transport`](../../../bundles/foundation/transport/README.md) bundle registers
the namespaces `/status`, `/threads` and `/projects` on that server when it
starts
([`host/process/service.ts`](../../../bundles/foundation/transport/src/host/process/service.ts));
the kernel's own namespace, `/doric/bridge`, is the
[desktop bridge](#the-desktop-bridge). The server accepts a message of at most
8,039,084 bytes, the base64 size of the largest image attachment the runtime
keeps plus 1 MiB for the envelope around it, and closes a connection that
sends a larger one
(`src/lib/socket-buffer.ts`).

On `/status`, `/threads` and `/projects` every event flows from the host to
the client; the host handles no event a client emits there
([`process/watch.ts`](../../../bundles/foundation/transport/src/host/process/watch.ts),
[`process/watch.ts`](../../../bundles/foundation/transport/src/host/process/watch.ts)).
A payload carries no version of its own; only the `type` of an event a bundle
appends to a Thread's log names that event's version (`comments.added/v1`).
A payload may gain optional fields and the log may carry new event types; a
client ignores the fields and the types it does not know.

```ts
import { Manager } from 'socket.io-client';

const manager = new Manager('http://127.0.0.1:3000');
const status = manager.socket('/status');
const project = manager.socket('/projects', { auth: { projectId } });

// A Manager holds one socket per namespace, so every watched Thread needs a
// Manager of its own. `auth` as a function is read again on each reconnect.
let afterSequence = 42;
const thread = new Manager('http://127.0.0.1:3000').socket('/threads', {
  auth: (send) => send({ threadId, afterSequence }),
});
thread.on('thread:snapshot', ({ events }) => {
  afterSequence = events.at(-1)?.sequence ?? afterSequence;
});
thread.on('agent:event', (event) => {
  afterSequence = event.sequence;
});
```

| Namespace               | Event               | Payload                                                                                |
| ----------------------- | ------------------- | -------------------------------------------------------------------------------------- |
| `/status`               | none                | A connection only confirms that the host is reachable.                                 |
| `/threads`              | `thread:snapshot`   | `{ threadId, projectId, project, thread, events }`                                     |
| `/threads`              | `agent:event`       | One stored event `{ projectId, threadId, promptId, sequence, type, event, createdAt }` |
| `/threads`, `/projects` | `thread:updated`    | The Thread record.                                                                     |
| `/threads`, `/projects` | `thread:deleted`    | `{ projectId, threadId }`                                                              |
| `/projects`             | `project:snapshot`  | `{ projectId, project, threads, terminals }`                                           |
| `/projects`             | `project:updated`   | The Project record.                                                                    |
| `/projects`             | `project:deleted`   | `{ projectId }`                                                                        |
| `/projects`             | `terminal:snapshot` | `{ projectId, terminals }`                                                             |
| `/projects`             | `terminal:updated`  | One terminal session.                                                                  |
| `/projects`             | `terminal:output`   | `{ projectId, threadId, terminalId, data, offset }`                                    |
| `/projects`             | `terminal:removed`  | `{ projectId, threadId, terminalId }`                                                  |
| `/threads`, `/projects` | `workspace:error`   | `{ code: 'replay_failed', message: 'The snapshot could not be loaded.' }`              |

The Project and Thread records are the ones the REST API answers
([Conventions](#conventions)), a stored event is the one
[Replay](#replay) describes, and a terminal session is the one
[Terminals](#terminals) describes. In `terminal:output`, `data` is the chunk
and `offset` the UTF-16 offset after it
([`terminal/src/contracts/index.ts`](../../../bundles/features/terminal/src/contracts/index.ts)).
`thread:updated` and `thread:deleted` reach the sockets subscribed to the
Thread and those subscribed to its Project; the `project:*` and `terminal:*`
events reach the sockets subscribed to the Project. A deletion notice leaves
the connection open
([`process/watch.ts`](../../../bundles/foundation/transport/src/host/process/watch.ts)).

### Subscriptions

A namespace middleware reads `socket.handshake.auth`, never the query
([`process/watch.ts`](../../../bundles/foundation/transport/src/host/process/watch.ts)):

- `/status` has no middleware and takes no parameters.
- `/threads` takes `auth: { threadId, afterSequence? }`: `threadId` is a
  UUID, and `afterSequence` a non-negative safe integer after coercion with
  `Number()` (so `""` and `null` read as `0`), default `0`. A handshake that
  fails is refused with the `connect_error` `Invalid thread subscription.`.
- `/projects` takes `auth: { projectId }`, a UUID. A handshake that fails is
  refused with `Invalid project subscription.`.
- The handshake does not check that the Thread or Project exists: an id that
  names nothing connects, and its snapshot carries `null` for each record it
  cannot read.

A Thread subscription runs in this order:

1. The host registers the socket first, so every live event and notice
   published from then on is kept for it.
2. It reads the stored Thread, its events after `afterSequence`, and the
   Thread's Project, and emits `thread:snapshot` with the events in sequence
   order; `projectId`, `project` and `thread` are `null` when missing.
3. It emits, as `agent:event`, the live events kept since step 1 in strict
   sequence order, starting at the snapshot's last sequence plus one. An event
   at or below that sequence is dropped, and an event that arrives after a gap
   waits until the missing one arrives, so a client receives each event once
   and in order.
4. It emits the kept `thread:updated` and `thread:deleted` notices in the
   order they arrived, then forwards each new event and notice as it is
   published.

A Project subscription registers the socket the same way and opens the
Project's terminal stream, reads the Project, its Thread tree and its terminal
sessions, and emits `project:snapshot` then `terminal:snapshot` with the same
sessions. `threads` is every Thread of the Project, children included, as a
flat array linked by `parentThreadId`. The kept notices follow in arrival
order. `terminal:output` is never kept: it reaches only a socket whose
snapshot is already out, and a client reads the output it missed from
`GET /terminals/:id?after=N` ([Terminals](#terminals)). The host keeps one
terminal stream per Project while at least one socket subscribes to it and
closes it with the last one
([`process/watch.ts`](../../../bundles/foundation/transport/src/host/process/watch.ts),
[`process/watch.ts`](../../../bundles/foundation/transport/src/host/process/watch.ts)).

When a snapshot read fails, the host emits `workspace:error` and disconnects
the socket; the payload never carries the cause.

Clients:

- Reuse one `Manager` for `/status` and the Project subscription so they share
  one Engine.IO connection. `Manager.socket(namespace)` returns the socket the
  Manager already holds for that namespace, so one Manager carries one
  `/threads` subscription: give each watched Thread a `Manager` of its own.
  Disconnecting a namespace socket ends its subscription on the host.
- socket.io-client reconnects with the `auth` it holds, so keep
  `afterSequence` at the last received sequence: update `socket.auth` or pass
  `auth` as a function. A Project reconnection receives the whole tree again;
  each Thread's history is replayed by its own subscription.

### Prompt events

A prompt's progress travels as stored events the runtime writes: each is an
`agent:event` whose `type` is the event's kind, whose `promptId` is the
prompt, and whose `event` body starts with that same `type`
([`domain/runner.ts`](../../../bundles/runtime/runtime/src/host/domain/runner.ts),
[`store/threads.ts`](../../../bundles/runtime/runtime/src/host/store/threads.ts)).

The same log carries the runtime's other events — `agent.cancelled` and
`agent.failed` `{ type, error? }`, `queue.paused` `{ type, reason? }` (`reason`
`storage_low` when storage stops the queue), `queue.resumed`, `queue.updated`
when the Thread's running prompt changes, and the rewind marker
`history.truncated` ([Replay](#replay)) — and every event the executor writes
through its session; the runtime README lists them under
[Event streams](../../../bundles/runtime/runtime/README.md#event-streams).
A bundle that appends to a Thread's log through `events/v1` writes under a
versioned type `<bundle>.<name>/v<N>`, such as `comments.added/v1`, with its
payload alone as `event`; the runtime publishes it as `agent:event` as soon as
it is committed
([`runtime/src/host/service.ts`](../../../bundles/runtime/runtime/src/host/service.ts),
[`runtime/src/host/appends.ts`](../../../bundles/runtime/runtime/src/host/appends.ts),
[`comments/src/host/comments.ts`](../../../bundles/features/comments/src/host/comments.ts)).

- `prompt.accepted` `{ type, text, source, queued, steer? }` records each
  accepted input. `text` is the input after configured-credential redaction,
  `source` its trusted origin, and `queued` whether it waits behind other
  work; `steer` names the running prompt when the input is a steer, whose
  `queued` is always `true`.
- `prompt.queued` `{ type, first? }` follows when the input waits in the
  queue; `first: true` puts it at the front.
- `prompt.started` `{ type }` marks the start of a run, and
  `prompt.edited` `{ type, text }` an edit of a queued input.
- `prompt.finished` `{ type, status, text, source, reason? }` ends the
  prompt, with `status` `completed`, `failed` or `cancelled`. Success is
  recorded only after conversation history is saved. Use this event, not the
  inner `agent.finished`. A persistence failure instead makes the Thread
  terminal with `persistence_failed`, so a client also observes Thread state.
  `reason` is `interrupted` when the reader's stop ended the run and
  `queue_removed` when the input was removed from the queue
  ([The prompt queue](#the-prompt-queue)).
- The reader's stop (`POST /threads/:id/interrupt`) ends a running prompt with
  `prompt.finished` `status: cancelled` and `reason: interrupted`, and the
  history it wrote stays. A prompt that has not started is not running, so
  the stop leaves it without a `prompt.finished`.
- `prompt.paused` `{ type, reason }` records an interruption that leaves the
  prompt unfinished. The host writes `reason` `host_stopped` when the host
  stops during the run, `host_restarted` when a boot finds a started prompt
  whose run left no pause, and `storage_low` when storage runs low during the
  run
  ([`domain/storage-pause.ts`](../../../bundles/runtime/runtime/src/host/domain/storage-pause.ts),
  [Storage protection](#storage-protection)). It also reads `reader_stopped`
  in a stored log and treats it as a pause only the reader takes up again; it
  writes no such pause
  ([`store/progress.ts`](../../../bundles/runtime/runtime/src/host/store/progress.ts),
  [`store/types.ts`](../../../bundles/runtime/runtime/src/host/store/types.ts)).
- `prompt.resumed` `{ type, attempt, first? }` records that the host takes a
  paused prompt up again, with `attempt` counting from `1`; a reader's own
  resume of the prompt appends the same event under the prompt's `promptId`.
  A resumable prompt is unfinished: a client that sees one — no
  `prompt.finished`, and a pause or a `prompt.resumed` as its last word — can
  offer the reader `POST /threads/:id/resume`.

### Steering and delivered results

`POST /threads/:id/steer` ([Request rules](#request-rules)) answers
`{ status, promptId }` with the steer's own id. With `steered`, the running
prompt takes the input in at its next safe point — after the tool batch in
flight, or before its final answer — and `interrupt: true` also aborts its
current step so it continues with the steer at once. With `queued`, no run
takes it in — the named prompt is not the one running, the queue is stopped,
the Thread is stopping or pausing, or storage is low — and the input is
queued at the back like an ordinary prompt; when the run ends while the steer
is being accepted, the steer waits at the front of the queue instead
([`domain/runner.ts`](../../../bundles/runtime/runtime/src/host/domain/runner.ts)).

The steer is recorded as `prompt.accepted` with `steer` naming the running
prompt. Taking it in appends `prompt.steered` `{ type, promptId, text,
source }` under the steer's own id, where `promptId` is the running prompt
([`domain/session.ts`](../../../bundles/runtime/runtime/src/host/domain/session.ts)).
A steer the run ends without reading returns to the front of the queue with
`prompt.queued` `first: true`.

Delegated results and background terminal results are delivered the same way,
without a request: a Thread that is running takes them in as steers of its
active prompt at the next safe point, without interrupting it; otherwise they
are queued. They can start further model and tool activity
([`domain/runner.ts`](../../../bundles/runtime/runtime/src/host/domain/runner.ts)).

## Docker deployment details

[`.Dockerfile`](.Dockerfile) builds the host from the repository root. Every
stage starts from `node:26-bookworm-slim` pinned by digest, and every archive
or binary it fetches with `curl` is checked against a recorded SHA-256, so a
changed one fails the build. Of the Debian packages, only those the host
runs sandboxes with are pinned by version — nftables and openssh-client in
`docker-runtime`, and e2fsprogs, iproute2, nftables, openssh-client, skopeo
and socat in `runtime`; the build tools, `ca-certificates`, `curl` and the
other packages install the versions the unpinned `apt-get update` finds.
Its stages:

- `rust-toolchain` is `RUST_IMAGE` (`rust:1.100.0-bookworm` pinned by
  digest, the channel of `rust-toolchain.toml`) and runs nothing:
  `agent-builder` copies its Cargo and rustup homes.
- `agent-builder` installs `ca-certificates`, `gcc` and `libc6-dev` (the
  linker and C library of the Rust build), copies `/usr/local/cargo` and
  `/usr/local/rustup` from `rust-toolchain` and sets `CARGO_HOME`,
  `RUSTUP_HOME`, `PATH` and `RUSTUP_TOOLCHAIN=1.100.0`, so rustup installs
  nothing. It copies `package.json`,
  `package-lock.json`, `nx.json`, `tsconfig.json`, `tsconfig.base.json`, `Cargo.toml`, `Cargo.lock`,
  `rust-toolchain.toml`, `scripts/sea-spike/stub-rs`, the
  root `project.json`, `buf.yaml`, `buf.gen.yaml` and `buf.lock`, the tree
  `benchmarks/proto-codec/proto` and the trees `patches`, `app`, `bundles`,
  `packages` and `tools`, and installs npm 11.13.0. It runs
  `npm ci --ignore-scripts`, so no lifecycle script runs, then Nx's
  `post-install` step itself and the root's `postinstall` itself,
  `npx patch-package --error-on-fail`, which applies `patches/` (the
  `@connectrpc/connect` 2.3.0 leak fix of
  [Bundle processes](../../../docs/features/bundle-processes.md)); compiles
  `packages/storage` and the host with `tsc --build`; writes the platform
  schemas; and runs
  `NX_DAEMON=false npx nx run doric-host:build-bundles --skip-nx-cache`, the
  target a local build runs, with no Nx daemon and no Nx cache.
  Its projects' `generate-proto` targets run `buf generate` on the root buf
  workspace, whose `buf.yaml` names every module directory, the benchmark's
  included, and `packages/bundle`'s depends on the root project's
  `proto-export`, which writes `dist/proto`. `buf` fetches the `buf.lock`
  dependencies from buf.build, verifying TLS against the `ca-certificates`
  store, so the build needs network access to buf.build; `protoc-gen-es` runs
  from `node_modules`.
  `build-bundles` builds every Nx project tagged `type:bundle`, then
  `stage --all` stages every directory `bundles/<group>/<id>` that holds a
  `manifest.json` into `app/backend/doric-host/dist/bundles`
  ([`project.json`](project.json),
  [`build/cli.ts`](../../../packages/bundle/src/build/cli.ts)). A failing
  bundle build fails the image build. `tsc` already writes the host under
  `app/backend/doric-host/dist/src`, the path the host's start command names.
  Last, three `find` commands prune `dist/target` to
  `dist/target/doric-sqlite/debug/doric-sqlite`, the executable the staged
  `sqlite` command names.
- `agent-runtime` holds the built `/workspace` on the base image. Compose's
  `migrate` service runs it.
- `docker-runtime` adds nftables, the OpenSSH client and a static Dropbear
  (`DROPBEAR_2026.94`, compiled in `dropbear-tools`) at
  `/opt/doric/firecracker/dropbearmulti`, and sets `DORIC_SANDBOX_SSH=true`.
  Compose's `docker` service runs it.
- `runtime`, the final stage, adds the pinned Debian packages e2fsprogs,
  iproute2, nftables, openssh-client, skopeo and socat, umoci 0.6.0 at
  `/usr/local/bin/umoci`, and the Firecracker assets at the paths the
  Firecracker provider reads by default
  ([`firecracker-sandbox/src/lib/firecracker.ts`](../../../packages/firecracker-sandbox/src/lib/firecracker.ts)):
  the VMM and jailer 1.16.1 from the x86_64 release at
  `/usr/local/bin/firecracker` and `/usr/local/bin/jailer`; the Linux 6.18
  guest kernel, compiled monolithic in `kernel-builder`, at
  `/opt/doric/firecracker/vmlinux`; the initramfs assembled in
  `initramfs-builder` from a static BusyBox 1.37.0, Dropbear and the boot
  scripts in [`firecracker/`](firecracker), at
  `/opt/doric/firecracker/initramfs.cpio`; and the static Dropbear at
  `/opt/doric/firecracker/dropbearmulti`. It also copies the static BusyBox to
  `/opt/doric/firecracker/busybox`. It creates the state and cache
  directories `/var/lib/doric/firecracker` and `/var/cache/doric/firecracker`
  with mode `0700` and sets `DORIC_HOST=0.0.0.0`, `DORIC_PORT=3000` and
  `DORIC_SANDBOX_SSH=true`. Compose's `firecracker` service runs it.

Each host stage runs `node app/backend/doric-host/dist/src/index.js` and
exposes port 3000.

The build context is filtered by [`.dockerignore`](../../../.dockerignore),
which excludes `.git`, `.nx`, `.env` and `.env.*` at the repository root,
every `dist`, `dist-*` and `node_modules` directory, every `*.log`,
`models/**/artifact` and `tmp`. Its `.env` patterns match only at the root, so
`COPY app ./app` copies `app/backend/doric-host/.env`, the file Compose reads
the deploy credentials from, into `agent-builder`, and with `/workspace` into
the `agent-runtime`, `docker-runtime` and `runtime` images.

The Compose profiles ([`compose.yaml`](compose.yaml)) need a Linux Docker
host: both host services share the host's network namespace. The `docker`
profile hands its host the Docker socket and the `NET_ADMIN` capability for
the nftables firewall the Docker provider manages
([`docker-sandbox/src/lib/host.ts`](../../../packages/docker-sandbox/src/lib/host.ts)).
The `firecracker` profile hands its host privileged mode, `/dev/kvm`,
`/dev/net/tun`, the cgroup filesystem read-write and its state and cache
volumes, and no Docker socket. The Firecracker provider runs the jailer as
uid and gid 0 by default, and its preflight refuses a host that is not Linux
x86_64, lacks read/write `/dev/kvm` or `/dev/net/tun`, cgroup v2, a working
`nft`, or IP forwarding, lacks a Firecracker asset or the state and cache
directories at their paths, runs another Firecracker or jailer than 1.16.1, or
lacks `debugfs`, `ip`, `mkfs.ext4`, `mount`, `skopeo`, `ssh`, `ssh-keygen`,
`truncate`, `umoci` or `umount`
([`firecracker-sandbox/src/lib/preflight.ts`](../../../packages/firecracker-sandbox/src/lib/preflight.ts),
[`firecracker-sandbox/src/lib/firecracker.ts`](../../../packages/firecracker-sandbox/src/lib/firecracker.ts),
[`firecracker-sandbox` README](../../../packages/firecracker-sandbox/README.md)).
That profile is a privileged harness for development and e2e runs, not a
production isolation boundary. Both host services mount the `doric-data`
volume read-write at `/var/lib/doric/data` and set `DORIC_STORAGE_PATH` to it,
so the `sqlite` bundle keeps its store there and the host measures that
filesystem
([Storage protection](#storage-protection)).

### Checking a 1.x database

`node dist/storage-migrate.mjs check-source [--source <URL>]`, built by `build-storage-scripts` beside `init`, reads every row of a 1.x PostgreSQL database, converts it to its 2.0 message and prints a report; it starts no bundle and writes nothing, so it can run against the live 1.x database before an upgrade. The URL is `--source`, or else `DORIC_V1_DATABASE_URL`; with neither, or an empty one, it exits 1 with `No 1.x database: pass --source <URL> or set DORIC_V1_DATABASE_URL.` The whole read is one read-only transaction, and the URL, which holds the password, is never printed; the connection times out after 10 s. Bad arguments print `usage: node storage-migrate.mjs check-source [--source <URL>]`, and no arguments or an unknown command print `usage: node storage-migrate.mjs init | check-source [--source <URL>] | copy [--source <URL>] [--replace]`; both exit 1. The report, on stdout, has one line per item: `<type>: <n> documents` (credentials count under `core.credential/v1`), `<prefix>: <s> streams, <n> entries`, `blobs: <n>`, one `dropped <type> <id> <path>` or `dropped <stream> <sequence> <path>` per dropped key, one `cut output <stream> <sequence>: <n> characters` per tool output cut to 524,288 characters and one `cut event <stream> <sequence>: <from> bytes to <to> bytes` per Thread event cut under 3,145,728 bytes, the counts `tool outputs cut: <n>` and `events cut: <n>` (always printed), then one `failed <type> <id>: <error>`, `failed <stream> <sequence>: <error>` or `failed blob <hash>: <error>` per row that does not convert, and last `Every 1.x row converts; nothing was written.` or `<n> rows do not convert; nothing was written.` It exits 0 when every row converts, 2 with `Upgrade to the last 1.x release first.` when the database is short of the last 1.x migration, and 1 otherwise (a failing row, bad arguments, an unreachable database). A Thread event that cannot be cut under 3,145,728 bytes, another stream entry over 3,145,728 bytes and a document over 16,777,216 bytes each count as a row that does not convert. It does not check the index-key limits or unique indexes, which only the engine computes; `copy` meets those at import. It needs the staged bundles: it takes each type's message from their descriptors, in `DORIC_BUNDLES_PATH` or else `bundles/` beside the script. Run from anywhere else, every document fails with `No storage_type message declares …`.

### Copying a 1.x database

`node dist/storage-migrate.mjs copy [--source <URL>] [--replace]`, built beside `init` and `check-source`, copies a 1.x PostgreSQL database into the store at `DORIC_STORAGE_PATH`. It starts the staged `sqlite` engine as the caller `doric` and reads the 1.x database as `check-source` does, read-only, so the 1.x tables are never written. The URL is `--source`, or else `DORIC_V1_DATABASE_URL`, and is never printed; with neither, or an empty one, it exits 1 with `No 1.x database: pass --source <URL> or set DORIC_V1_DATABASE_URL.` before the store is opened. Bad arguments print `usage: node storage-migrate.mjs copy [--source <URL>] [--replace]` and exit 1; an unset or empty `DORIC_STORAGE_PATH` exits 1 with `DORIC_STORAGE_PATH is not set.` The staged bundles are `DORIC_BUNDLES_PATH`, or else `bundles/` beside the script. The step-by-step upgrade with Compose is [Upgrading from 1.x](#upgrading-from-1x).

In order, it:

1. Reads the layout marker, the migration progress and the host heartbeat. A heartbeat less than 60 seconds old means a host uses the store: it exits 2 with `A Doric host is using this store (last seen <n> s ago on <hostname>); stop it first.` and writes nothing. An older heartbeat, left by a host that did not stop cleanly, is reported as `ignored a stale host heartbeat: last seen <n> s ago on <hostname>` and ignored.
2. Checks that the 1.x database has every 1.x migration applied; otherwise it exits 2 with `Upgrade to the last 1.x release first.`, before anything is cleared, also for a database too old to hold the storage tables.
3. With `--replace`, clears the whole store, whether or not the 1.x database changed, which discards what 2.0.0 wrote.
4. With the marker present, compares the marker's fingerprint of the 1.x database (its last commit position, its credentials' count and newest `updated_at`, and digests of its blob hashes and type declarations) with the database's: equal prints `Already migrated.` and exits 0; different exits 2 with `The 1.x database changed after the migration; run with --replace to copy it again, which discards what 2.0.0 wrote.` A store set up by `init` has a marker without a fingerprint, which never counts as equal: `copy` without `--replace` on it exits 2 with that message, and `--replace` is the way out.
5. Without a marker, a store that holds the migration progress, whatever other keys it holds, is cleared and copied again: that is the state a stopped run leaves. An empty store is copied. Without a marker or the progress, a non-empty store exits 2 with `The store holds data but no layout marker; nothing was written.`
6. Writes the migration progress with the fingerprint, then the identity from 1.x (`hostId` and `storageGeneration` unchanged, or a new one when 1.x has none), and reports, without writing it, each 1.x type whose indexes differ from the staged descriptors' as `indexes differ <type>: 1.x <json>; descriptors <json>`, where `descriptors` is `none` when no staged message declares the type.
7. Converts every row as `check-source` does and writes it with `storage/v2.Import`, at most 500 records or 32 MiB of values per call (a row over 32 MiB goes alone, and a second truncation mark on one stream starts a new call), each record under its bundle's prefix and blobs under `runtime/`; after each call it compares the five counts `Import` answers with what the call sent, then reads every document and entry back with `storage/v2.Inspect` and compares the bytes. After the last call it runs `storage/v2.Check` over the whole store: the first violation stops the copy, and then, for every prefix, the documents, entries and blobs `Check` counted must equal what the copy wrote (an absent prefix counts 0).
8. Writes the layout marker, with the fingerprint and the counts per bundle, and deletes the migration progress in one commit.

The report goes to stdout, a refusal or error to stderr. After a full copy the report is the `check-source` report, preceded by any stale-heartbeat and index-difference lines, and ends with `Copied every 1.x row; the layout marker is written.` The copy stops at the first row that does not convert, does not import (`<message> (<code>)`, for instance an index key over the engine's limits, a `unique_conflict`, or an `invalid_input` for an entry with empty bytes), whose call `Import` answers with counts other than what it sent (`failed <owner>/ Import: Import answered …`), or that does not read back the same, or when `Check` reports a violation (`failed <prefix>/ Check: <problem> at <key hex>: <message>`) or other counts (`failed <prefix>/ Check: Check counted <d> documents, <e> entries and <b> blobs; the copy wrote <d'>, <e'> and <b'>.`); it then prints the lines so far, one `failed …` line and `The copy stopped before the marker; run it again after fixing the row.` After a `Check` violation or a count mismatch the `failed` line names a prefix, not a row: run `storage-inspect.mjs check` on the store to see the violations, fix the source, then run `copy --replace` (after an `Import`, read-back or `Check` failure, only the stale-heartbeat and index-difference lines, the `failed` line and the stop line, with no counts), exits 1 and writes no marker, so the host still refuses the store and the next run starts over. Exit codes: 0 copied or already migrated; 2 a host in use, a changed source without `--replace`, data without a marker, or a database short of the last 1.x migration; 1 anything else.

### Inspecting a store

`node dist/storage-inspect.mjs <command>`, built by `build-storage-scripts` beside `storage-migrate.mjs`, reads the store at `DORIC_STORAGE_PATH` and never writes it. The staged bundles are `DORIC_BUNDLES_PATH`, or else `bundles/` beside the script. It starts the staged `sqlite` engine read-only (`DORIC_SQLITE_READ_ONLY=1`) as the caller `doric`, so it may run beside a live host on the same store: it sees what the host has committed, and the host keeps writing.

```text
usage: node storage-inspect.mjs get <type> <id> | keys [--bundle <id>] [--prefix <element> …] [--limit N] | raw <start hex> <end hex> [--limit N] | check
```

| Command                                                   | Prints, one JSON object per line on stdout                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `get <type> <id>`                                         | `{"key","type","id","revision","size","updatedAt","indexKeys","value"}`: each index key decoded as its tuple, or `{"key":"<hex>","absent":true}`; `revision` and `updatedAt` are `null` when the header has none; `value` in protobuf's JSON mapping, or its hex with `"undecoded":true`. An absent document exits 1 with `The document <type> <id> is not stored.`            |
| `keys [--bundle <id>] [--prefix <element> …] [--limit N]` | `{"key","prefix","tuple","version"}` per key, in key order. With `--bundle`, the keys under that bundle whose tuple starts with the `--prefix` elements; without it, the keys of `Inspect`'s `raw` scope over `[empty, FF)`. Either stops at `--limit` keys (default 100). Values are read and dropped: there is no keys-only read.                                            |
| `raw <start hex> <end hex> [--limit N]`                   | `{"key","prefix","tuple","version","value"}` per key in `[start, end)`, plus `"record"` (a layout record's header), and `"decoded"` for a document, a stream entry or a `doric/` record, neither for a type, a stream head or a mark (a header with no value), or `"undecoded":true` otherwise.                                                                                |
| `check`                                                   | Each violation `storage/v2.Check` finds (`{"problem","prefix","key","message"}`), then `marker_missing` when the layout marker is absent, does not decode as a `LayoutMarker` or is not version 1, `unknown_prefix` for a prefix that is neither `doric` nor a staged bundle, then `{"prefix","keys","documents","entries","blobs"}` per prefix. It prints after `Check` ends. |

Arguments: `--prefix` takes exactly one element per occurrence and may be repeated; each element is parsed as JSON (`--prefix 1` is the number 1, `--prefix '"1"'` the string). `--prefix` without `--bundle`, a non-JSON element, a `--limit` outside 1–1000 (default 100), a repeated `--limit` or `--bundle`, bad hex, or `check` with an argument print the usage line and exit 1, before the store is opened. Keys and values in hex are lowercase.

Values decode with the descriptor sets the store holds, not the staged ones: a document with the set its type's declaration names, a stream entry with the set its owner's `("schema.current")` names, as the message whose `stream_entry` prefix is the longest match of the stream. A set field marked `(doric.platform.v1.field).secret` prints `"[redacted]"` at any depth, inside `Any` too, and a secret list or map is replaced whole. A credential's non-empty `sealedSecret` prints `"[sealed]"`, by `get` and by `raw`.

Exit codes: 0 the command printed what it read (`check`: nothing violated); 1 a usage error, an unset or empty `DORIC_STORAGE_PATH` (`DORIC_STORAGE_PATH is not set.`), an absent document for `get`, a violation for `check` (`marker_missing` and `unknown_prefix` included), or any error, printed to stderr. It refuses no state, so it never exits 2.

Caveats: the read-only mode still needs a writable directory for the `-shm` file, and a read-only volume is untested. A `check` or a large `raw` holds one snapshot while it runs, so the host's WAL grows meanwhile.

### The sandbox image

The Docker profile runs sandboxes from the image built from
[`.sandbox.Dockerfile`](.sandbox.Dockerfile), on `node:22-bookworm`. On top of
the base image's Git it adds, each checked by the build:

- the GitHub CLI 2.101.0, from its checksum-verified release, for `amd64` and
  `arm64`;
- the runtime libraries Electron needs, with Xvfb for headless runs, and the
  xpra screen server with its HTML5 client under `/usr/share/xpra/www`, so a
  sandbox builds desktop apps and serves its Project screen;
- Debian's Docker engine and CLI, so a sandbox builds the images its Project
  describes once a daemon is reachable;
- esbuild 0.28.2, the version the
  [`papercraft`](../../../bundles/features/papercraft/package.json) bundle
  depends on, under `/opt/doric/bundler`, so component previews bundle inside
  the sandbox; on an image without it they bundle on the host, reading each
  file through it
  ([`papercraft/src/host/sandbox.ts`](../../../bundles/features/papercraft/src/host/sandbox.ts)).

The image is a deployment choice read from the environment: both sandbox
providers take `DORIC_SANDBOX_IMAGE` and default to the plain
`node:22-bookworm`
([`docker/src/host/sandbox.ts`](../../../bundles/sandboxes/docker/src/host/sandbox.ts),
[`firecracker/src/host/sandbox.ts`](../../../bundles/sandboxes/firecracker/src/host/sandbox.ts)).
Compose's `docker` service passes `DORIC_SANDBOX_IMAGE` with the default
`doric-sandbox:local`. Build the tag before `up`:

```sh
# from the repository root, before `docker compose --profile docker up`
docker build -f app/backend/doric-host/.sandbox.Dockerfile -t doric-sandbox:local app/backend/doric-host
```

The Docker provider pulls an image only when the daemon does not hold it, so a
tag that was never built fails the pool's image pull rather than falling back
to the plain Node image
([`docker-sandbox/src/lib/provider.ts`](../../../packages/docker-sandbox/src/lib/provider.ts)).

The Firecracker provider reads no local Docker tag. It copies the image with
`skopeo` from `docker://<image>` without credentials, as the `linux/amd64`
manifest, so the image must be an anonymous public OCI image; a reference that
is empty, holds `://` or holds whitespace fails with `Firecracker image must
be a public OCI registry reference`
([`firecracker-sandbox/src/lib/image.ts`](../../../packages/firecracker-sandbox/src/lib/image.ts)).
This image serves Firecracker only once an `amd64` build of it is published to
a public registry and `DORIC_SANDBOX_IMAGE` names it. Compose's `firecracker`
service passes no `DORIC_SANDBOX_IMAGE`, so under Compose it runs
`node:22-bookworm` ([`compose.yaml`](compose.yaml)).

The sandbox's Docker CLI reaches a daemon only where the sandbox is given
`/var/run/docker.sock` or the privileges `dockerd` needs. With
`DORIC_SANDBOX_DOCKER_SOCKET=true`, and when the provider reaches the daemon
over a Unix socket, the Docker provider mounts that socket at
`/var/run/docker.sock` in every Project sandbox; any other value, or a
connection that is not a Unix socket, leaves it out
([`docker/src/host/sandbox.ts`](../../../bundles/sandboxes/docker/src/host/sandbox.ts),
[`docker-sandbox/src/lib/docker.ts`](../../../packages/docker-sandbox/src/lib/docker.ts),
[`docker-sandbox/src/lib/provider.ts`](../../../packages/docker-sandbox/src/lib/provider.ts)).
Compose passes `false` unless the environment file sets the variable, because
a sandbox holding the socket drives the host's Docker daemon;
[`.env.example`](.env.example) sets it to `true` for local development. Keep
it off where Projects are not yours.

### Build traps

Two traps break the image build or the deployed catalog:

- Every bundle must be an Nx project tagged `type:bundle` and live in
  `bundles/<group>/<id>` with a `manifest.json`. `build-bundles` builds the
  tagged projects; `stage --all` stages the manifest directories. A manifest
  whose project has no tag is not built, so `stage` fails on its missing
  `dist/manifest.json` and the image build fails (the `.dockerignore` excludes
  `**/dist`, so no local build hides it). A tagged project outside
  `bundles/<group>/<id>` is built but never staged, and nothing reports it:
  the bundle is not in `dist/bundles`, so the host never loads it
  ([`project.json`](project.json),
  [`build/cli.ts`](../../../packages/bundle/src/build/cli.ts)).
- `package-lock.json` must be resolvable by npm 11: `agent-builder` installs
  npm 11.13.0 before `npm ci`
  ([`.Dockerfile`](.Dockerfile)), the version CI pins, although
  `node:26-bookworm-slim` already ships an npm 11. A
  lock rewritten by npm 10 fails `npm ci` with
  `Missing: <package> from lock file`; regenerate it with
  `npx npm@11 install --package-lock-only`.

## Upgrading from 1.x

Version 2.0.0 stores its data in a SQLite file in the volume `doric-data`, not
in PostgreSQL. A 1.x deployment is copied once, before the first start of
2.0.0, with `storage-migrate.mjs` ([Checking a 1.x database](#checking-a-1x-database),
[Copying a 1.x database](#copying-a-1x-database)); the copy only reads the 1.x
tables. Run every command from `app/backend/doric-host`, where Compose reads
`.env` on its own and names the project `doric-sandbox`, the name 1.x used, so
1.x's volume `doric-sandbox_postgres-data` is found again.

1. On 1.x: update to the last 1.x release (the last `main` before 2.0.0; 1.x
   has no release tag) and start it once, so its `prisma migrate deploy`
   brings the database to the last 1.x schema; then `docker compose down`
   (without `-v`, which would delete the volumes). On a database short of the
   last 1.x migration, `copy` refuses with exit 2 and
   `Upgrade to the last 1.x release first.`; `check-source` refuses it the
   same way.
2. Check out 2.0.0 and keep `.env`. Build the 2.0.0 images first with
   `docker compose --profile docker build`: `run` builds only a missing image,
   and 1.x's `migrate` image has the same name and holds no
   `storage-migrate.mjs`. Run
   `docker compose -f compose.yaml -f compose.postgres-v1.yaml run --rm migrate node app/backend/doric-host/dist/storage-migrate.mjs check-source`
   and read the report. A `firecracker` deployment uses
   `--profile firecracker` in place of `--profile docker`, here and in step 4.
3. Run the same with `copy`. The overlay
   [`compose.postgres-v1.yaml`](compose.postgres-v1.yaml) starts 1.x's
   `postgres` on its volume and gives `migrate` the variable
   `DORIC_V1_DATABASE_URL`.
4. Run `docker compose -f compose.yaml -f compose.postgres-v1.yaml stop postgres`,
   then start 2.0.0 as usual (`docker compose --profile docker up -d`); `init`
   finds the marker.
5. Optionally, `docker compose run --rm migrate node app/backend/doric-host/dist/storage-inspect.mjs check`
   ([Inspecting a store](#inspecting-a-store)).

The overlay declares 1.x's `postgres` service as 1.x's `compose.yaml` did (the
image digest, `DORIC_POSTGRES_USER`, `DORIC_POSTGRES_PASSWORD` and
`DORIC_POSTGRES_DB` from `.env`, the health check and the volume
`postgres-data`), without the published port, and adds to `migrate`
`DORIC_V1_DATABASE_URL`, built from the same three values, and a wait for
`postgres` to be healthy. `migrate` keeps its command, `DORIC_STORAGE_PATH`
and the `doric-data` mount. Use the overlay only for the upgrade.

**`.env`.** [`compose.yaml`](compose.yaml) passes `DORIC_POSTGRES_USER` and
`DORIC_DATABASE_URL` to `migrate`, empty when unset. While either is set and
not empty and the store is empty, `init` exits 2 with
`A 1.x database is configured: copy it first …`, so 2.0.0 never starts empty
beside an uncopied 1.x database. To start empty instead, remove the
`DORIC_POSTGRES_*` entries and `DORIC_DATABASE_URL` from `.env`. That start
writes a layout marker that records no 1.x database, so a later plain `copy`
exits 2 with `The 1.x database changed after the migration …`, and
`copy --replace` discards everything 2.0.0 wrote before copying 1.x.

**Project names.** Run every command with the project name 1.x used. If you
started 1.x with `npm run doric:docker:build`, which uses `-p doric`
([`package.json`](../../../package.json)), add `-p doric` after
`docker compose` in every command above and below; your volume is
`doric_postgres-data`.

**A database elsewhere.** A 1.x database on another server is copied without
the overlay: `docker compose run --rm migrate node app/backend/doric-host/dist/storage-migrate.mjs copy --source <URL>`,
or natively
`node app/backend/doric-host/dist/storage-migrate.mjs copy --source <URL>`
with `DORIC_STORAGE_PATH` set. `check-source` takes `--source` the same way.

**A native (macOS) deployment.** 1.x's native host used the Compose
`postgres`, published on `127.0.0.1:5432` (`DORIC_POSTGRES_PORT`); the overlay
publishes no port. From the 1.x checkout, start that database with
`docker compose up -d postgres` in `app/backend/doric-host`. Then, from the
2.0.0 checkout's root, with the native section's variables loaded, build the
host and copy natively:

```sh
npx nx build doric-host
node app/backend/doric-host/dist/storage-migrate.mjs copy --source "postgresql://$DORIC_POSTGRES_USER:$DORIC_POSTGRES_PASSWORD@127.0.0.1:5432/$DORIC_POSTGRES_DB"
```

`DORIC_STORAGE_PATH` must name the store's existing directory. Stop the 1.x
database afterwards with `docker compose stop postgres` from the 1.x checkout.

**Exit 2.** `copy` exits 2, writing nothing, when a host uses the store (stop
it first), when the 1.x database is short of the last 1.x migration (step 1),
when the store holds data but no layout marker
(`The store holds data but no layout marker; nothing was written.`), and when
the 1.x database changed after a copy, or after 2.0.0 started empty (see
`.env`): then `copy --replace` discards what 2.0.0 wrote and copies 1.x again.

**The stopped `postgres`.** Later `up` calls without the overlay warn about
the stopped `postgres` container as an orphan.
`docker compose -f compose.yaml -f compose.postgres-v1.yaml rm postgres`
removes the container, not its volume.

### Rolling back

2.0.0 cannot be undone in place: 1.x cannot read the `sqlite` store, and the
desktop and the host must have the same major version. The copy left the 1.x
tables as they were at the upgrade. To roll back:

1. Stop 2.0.0 with `docker compose down`, without `-v`.
2. Check out the last 1.x release (the last `main` before 2.0.0). 1.x and
   2.0.0 share local image names, so build the 1.x images first with
   `docker compose --profile docker build` (`--profile firecracker` for a
   `firecracker` deployment), then start it as before: its `compose.yaml` runs
   `postgres` on the unchanged volume `postgres-data`. Install the 1.x desktop
   on each machine.

Everything written on 2.0.0 is lost: Threads, events, settings and
credentials changed since the upgrade. The desktop needs no step; views
changed on 2.0.0 are not kept. The volume `doric-data` is left;
`docker volume rm doric-sandbox_doric-data` (`doric_doric-data` under
`-p doric`) removes it.

To upgrade again after 1.x has written, run `copy --replace`: without it
`copy` exits 2, since the 1.x database changed after the migration.

Once a rollback is no longer wanted, remove the 1.x data with
`docker volume rm doric-sandbox_postgres-data` (`doric_postgres-data` under
`-p doric`), or drop the database on its other server.

## Provider kinds

The provider kinds are the ones the provider bundles of the default
[`composition.json`](composition.json) register:

| Kind         | Serves                                                                                                           | Advertised |
| ------------ | ---------------------------------------------------------------------------------------------------------------- | ---------- |
| `openai`     | Any endpoint that answers the OpenAI Responses API.                                                              | yes        |
| `openrouter` | OpenRouter Chat Completions with curated model profiles, live capability discovery and structured-output repair. | yes        |
| `claude`     | Anthropic Messages through a Claude Code subscription login.                                                     | yes        |
| `codex`      | The ChatGPT Codex Responses backend.                                                                             | no         |

Each kind is defined in its bundle's `src/host/kind.ts`
([`openai`](../../../bundles/providers/openai/src/host/kind.ts),
[`openrouter`](../../../bundles/providers/openrouter/src/host/kind.ts),
[`claude`](../../../bundles/providers/claude/src/host/kind.ts),
[`codex`](../../../bundles/providers/codex/src/host/kind.ts)).
`GET /providers/kinds` lists the advertised kinds, and a kind that is not
advertised is still accepted by `POST /providers/models` and `PUT /config`
([Configuration and providers](#configuration-and-providers)).

## Persistence and security

### Database

Since S84 the host boots on the `sqlite` bundle's store
(`composition.json` maps `storage/v2` to `sqlite`), and since S85b no other
store exists: slice S85b deleted the `postgres` bundle.

**The file.** The store is `$DORIC_STORAGE_PATH/doric.sqlite3`, beside its
`-wal` and `-shm` files, in a directory that must exist; it holds the tables
`kv` and `kv_position`, every record a key and a value
([`sqlite`](../../../bundles/foundation/sqlite/README.md#the-file)). Each bundle's records are under
the prefix `<bundleId>/`, written through `storage/v2` and decoded by the
engine with the descriptors the bundle registers; the platform's own keys are
under `doric/`, which only the caller `doric` reaches through `storage.kv/v1`
([`storage-keys.ts`](../../../packages/bundle/src/platform/storage-keys.ts)).
`npx nx run doric-host:migrate` and the Compose `migrate` service run
`storage-migrate.mjs init`, which writes the layout marker and the identity
once (`storage-migrate.mjs copy` writes them too, from a 1.x database) ([Natively](#natively)); startup never writes them, and a store without
the marker stops the host with `storage_not_migrated`.

**Records.** The host's bundles store these records:

| Record                                 | Document id or stream                                   | Indexes                           | Defined in                                                                                             |
| -------------------------------------- | ------------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `core.settings/v1` document            | the settings id, such as `host-config.configuration/v1` | none                              | [`core/src/contracts/storage.ts`](../../../bundles/foundation/core/src/contracts/storage.ts)           |
| `core.settings-generation/v1` document | `global`                                                | none                              | [`core/src/contracts/storage.ts`](../../../bundles/foundation/core/src/contracts/storage.ts)           |
| `core.credential/v1` document          | the credential id                                       | `name`, `byName`                  | [`credential.proto`](../../../bundles/foundation/core/proto/doric/core/credential/v1/credential.proto) |
| `runtime.project/v1` document          | the Project id                                          | `byCreated`, `byOpen`             | [`runtime/src/contracts/storage.ts`](../../../bundles/runtime/runtime/src/contracts/storage.ts)        |
| `runtime.thread/v1` document           | the Thread id                                           | `byProject`, `byParent`, `byOpen` | [`runtime/src/contracts/storage.ts`](../../../bundles/runtime/runtime/src/contracts/storage.ts)        |
| `runtime.history/v1` document          | `<threadId>:<part>`, one provider-history part          | `byThread`                        | [`runtime/src/contracts/storage.ts`](../../../bundles/runtime/runtime/src/contracts/storage.ts)        |
| `runtime.attachment/v1` document       | `<threadId>:<attachmentId>`; the bytes are a blob       | `byProject`, `byThread`, `byBlob` | [`runtime/src/contracts/storage.ts`](../../../bundles/runtime/runtime/src/contracts/storage.ts)        |
| `runtime.migration/v1` document        | the fixed id `migrationDocumentId`                      | none                              | [`runtime/src/contracts/storage.ts`](../../../bundles/runtime/runtime/src/contracts/storage.ts)        |
| `mcp.server/v1` document               | the server id                                           | `byProject`                       | [`mcp/src/host/store.ts`](../../../bundles/features/mcp/src/host/store.ts)                             |
| Thread event stream                    | `runtime.thread.events/<threadId>`                      | none                              | [`runtime/src/host/store/events.ts`](../../../bundles/runtime/runtime/src/host/store/events.ts)        |

The identity, `doric/("meta","identity")`, is `{ hostId, storageGeneration }`:
`init` writes it with a random UUID as `hostId`, and every start reads it
unchanged. A desktop keeps its local history snapshots under
`<hostId>/<storageGeneration>/`, so after either value changes it stops using
the old snapshots and replays from the host
([`history/src/desktop/index.ts`](../../../bundles/desktop/history/src/desktop/index.ts),
[local history](../../../docs/features/local-history.md)).

**Retention.** Nothing expires with time; a record stays until the code below
removes it.

- Deleting a Thread deletes its documents and those of its descendant
  Threads, with their history parts and attachment records, and drops their
  event streams
  ([`store/threads.ts`](../../../bundles/runtime/runtime/src/host/store/threads.ts));
  deleting a Project does the same for every Thread it holds
  ([`store/projects.ts`](../../../bundles/runtime/runtime/src/host/store/projects.ts)).
  Dropping a stream deletes its entries and truncation marks.
- A rewind truncates the Thread's stream above the rewound sequence. The
  stream's counter never decreases, so a sequence is never reused, and the
  truncation leaves a mark under its commit position
  ([`commit.rs`](../../../bundles/foundation/sqlite/storage/src/commit.rs)).
- After the commit that deletes an attachment record, its blob is deleted
  when no `runtime.attachment/v1` record names it any more; a blob whose
  delete fails stays, and nothing reads it
  ([`store/attachments.ts`](../../../bundles/runtime/runtime/src/host/store/attachments.ts)).
- Deleting an MCP server, or its Project, deletes its `mcp.server/v1`
  document and its `MCP_TOKEN` credentials
  ([`mcp/src/host/operations.ts`](../../../bundles/features/mcp/src/host/operations.ts)).
- Every other credential stays until `DELETE /credentials/:id`.

**Backup and restore.** Take a backup with the host stopped
(`docker compose stop`): copy `doric.sqlite3`, and its `-wal` and `-shm` files
when they exist, from the volume `doric-data`. After a clean stop the `-wal`
file is empty, so `doric.sqlite3` holds every commit. To restore, put the files
back with the host stopped; `init` finds the marker. There is no online backup
and no command to compact the file: the engine never runs `VACUUM`, so the
pages a delete frees are reused by later writes and the file never shrinks
([`docs/designs/grpc-processes.md`](../../../docs/designs/grpc-processes.md),
"Checkpoints, space and backups").

**1.x.** 1.x kept everything in PostgreSQL. Its 22 migrations are kept,
byte for byte, as fixtures of the one-time migration's tests
([`tests/fixtures/postgres-v1/migrations/`](tests/fixtures/postgres-v1/migrations/)),
which apply them to a test database and read the 1.x rows with SQL. To check a 1.x database before an upgrade, see [Checking a 1.x database](#checking-a-1x-database).

### Network exposure

The API has no authentication. It listens on `DORIC_HOST` (default `0.0.0.0`)
([`src/index.ts`](src/index.ts)), and the Compose host services use the host
network ([`compose.yaml`](compose.yaml)), so every client that reaches the port
has full access, including `GET /projects/:id/ssh`, `GET /vms/:id/ssh` and the
Thread event [replay](#replay)
([`operations/projects.ts`](../../../bundles/foundation/transport/src/host/api/operations/projects.ts),
[`operations/host.ts`](../../../bundles/foundation/transport/src/host/api/operations/host.ts),
[`operations/threads.ts`](../../../bundles/foundation/transport/src/host/api/operations/threads.ts)).
Keep it on an isolated, trusted network. Secrets are kept only in the
credential store: the [Credentials](#credentials) routes write them, and so do
the Claude sign-in of `claude-login` (the `API_TOKEN` credential `Claude`,
[`claude-login/src/host/login.ts`](../../../bundles/features/claude-login/src/host/login.ts))
and an MCP server's OAuth sign-in (`MCP_TOKEN`). The configuration names
credentials by id and never holds a secret
([`operations/credentials.ts`](../../../bundles/foundation/transport/src/host/api/operations/credentials.ts)).

### Credentials

The host keeps every secret it holds in one credential store, one
`core.credential/v1` document per named credential, which `core` keeps in
`storage/v2`
([`secrets/records.ts`](../../../bundles/foundation/core/src/host/secrets/records.ts)). A credential's kind fixes its fields
([`basic/secrets.ts`](../../../packages/bundle/src/contracts/basic/secrets.ts),
[`git/src/host/credentials.ts`](../../../bundles/features/git/src/host/credentials.ts)):

| Kind                | Fields                          | Registered by    | Use                                                                   |
| ------------------- | ------------------------------- | ---------------- | --------------------------------------------------------------------- |
| `API_TOKEN`         | `secret`                        | the platform     | Authentication: a provider key, the GitHub token, the Claude sign-in. |
| `USERNAME_PASSWORD` | `username`, `secret`            | the platform     | Authentication with a name.                                           |
| `GIT`               | `username`, `email` (no secret) | the `git` bundle | The identity the agent's git commands commit with.                    |
| `MCP_TOKEN`         | `secret`                        | the `mcp` bundle | An MCP server's OAuth tokens and client secret.                       |

An `MCP_TOKEN` credential holds one OAuth access token, refresh token or
client secret and is named `mcp:<serverId>:<part>`; the kind is registered by
[`mcp/src/host/service.ts`](../../../bundles/features/mcp/src/host/service.ts) and
defined in
[`mcp/src/host/credentials.ts`](../../../bundles/features/mcp/src/host/credentials.ts).
The REST API's [Credentials](#credentials) routes manage them, and
[the credentials feature](../../../docs/features/credentials.md) describes how
the product uses them.

**Encryption.** A non-empty secret is stored as the envelope
`v1:<nonce>:<tag>:<ciphertext>`: AES-256-GCM under `DORIC_CREDENTIAL_KEY`,
with a random 12-byte nonce, the 16-byte authentication tag and the UTF-8
ciphertext, each in base64, in the document's `sealedSecret`. An empty secret
is stored as `''`, unencrypted
([`envelope.ts`](../../../bundles/foundation/core/src/host/secrets/envelope.ts)).
Secrets are sealed only inside `core`; no route answers a secret.

`DORIC_CREDENTIAL_KEY` has no default. Generate it with
`openssl rand -base64 32` and keep it: a stored secret opens only under the
key that sealed it. `core` reads the key at the first credential read or
write and keeps the cipher it builds
([`secrets/records.ts`](../../../bundles/foundation/core/src/host/secrets/records.ts)).
At startup, the `credential_activation` step lists every stored credential
once ([`core/src/host/services.ts`](../../../bundles/foundation/core/src/host/services.ts)),
so a failure below that a read hits fails startup there. As with every start
step, the reason is not logged: the log shows `Activating stored credentials`,
then `Doric failed to start` with `stage: credential_activation`
([`src/index.ts`](src/index.ts)). By key state:

- **Malformed**: a valid key is exactly 44 standard-base64 characters ending
  in `=`, surrounding whitespace ignored
  ([`envelope.ts`](../../../bundles/foundation/core/src/host/secrets/envelope.ts)).
  Any other value fails every credential read and write with
  `DORIC_CREDENTIAL_KEY must be 32 base64-encoded bytes.`, so startup fails
  at `credential_activation` ([Configuration](#configuration)). Deleting a
  credential never builds the cipher, so it still works.
- **Unset or blank**: reads succeed while no stored credential holds a
  non-empty secret; as soon as one does, `list`, and so startup, fails with
  `credential_key_required`
  (`DORIC_CREDENTIAL_KEY is required while a stored credential holds a secret.`).
  Storing any secret, `''` included, fails with
  `credential_storage_unavailable`
  (`DORIC_CREDENTIAL_KEY is required to store a credential secret.`), which
  the API answers with `503`.
- **Another key** than the one that sealed a secret, or a stored value that
  is not a `v1` envelope: reading it fails with `credential_unreadable`; an
  unreadable row is an error, never an empty secret. At startup this fails
  `credential_activation`.

**Redaction.** The core replaces every occurrence of each non-empty stored
secret with `[REDACTED]` in an event before it is written
([`events/service.ts`](../../../bundles/foundation/core/src/host/events/service.ts),
[`secrets/cache.ts`](../../../bundles/foundation/core/src/host/secrets/cache.ts))
and in every log line
([`shared/log.ts`](../../../bundles/foundation/core/src/shared/log.ts),
[`shared/redact.ts`](../../../bundles/foundation/core/src/shared/redact.ts)),
together with every secret a bundle adds through `addRedaction` of
`secrets/v1`
([`secrets/cache.ts`](../../../bundles/foundation/core/src/host/secrets/cache.ts)).
The runtime also redacts a token it has written into a sandbox, whether or not
the store still holds it
([`domain/service.ts`](../../../bundles/runtime/runtime/src/host/domain/service.ts),
[`domain/redactor.ts`](../../../bundles/runtime/runtime/src/host/domain/redactor.ts)).

### Git and GitHub inside the sandbox

The host applies the Git identity and the GitHub token to a Project's sandbox
([`git-credentials.ts`](../../../bundles/runtime/runtime/src/host/domain/git-credentials.ts);
[the Git feature](../../../docs/features/git.md)):

- `git config --global` `user.name` and `user.email` for the identity;
- when a token is configured, `credential.helper store` plus a
  `~/.git-credentials` written 0600 with
  `https://<username>:<token>@github.com`, and a `~/.config/gh/hosts.yml`
  written 0600 so the token authenticates the sandbox's `gh`. The username is
  the identity's, or `oauth2` without one.

The credentials the configuration chooses are used. Without a choice, the
identity is the one `GIT` credential, and the token the one `API_TOKEN`
credential no provider names; none leaves that half off. A chosen credential
that is missing, or several candidates, leave that half off with the warning
`A credential was not applied: <reason>`, and the prompt goes on
([`git-credentials.ts`](../../../bundles/runtime/runtime/src/host/domain/git-credentials.ts)).
The host applies the pair when a lease is acquired and again whenever the
current pair differs from the one the sandbox holds, because the chosen
credentials follow the current configuration while every other value stays
captured per Project
([`domain/service.ts`](../../../bundles/runtime/runtime/src/host/domain/service.ts)).
The token travels only through the sandbox process environment, so it never
appears in a command argument, a tool argument or result, an event, or a log
line; a write that fails is the warning `Git credentials could not be applied`,
naming the Project and nothing else.

## Storage protection

The runtime checks the filesystem that holds the store before it dispatches
each prompt and every three seconds while a run executes
([`storage-pressure.ts`](../../../bundles/runtime/runtime/src/host/domain/storage-pressure.ts),
[`runner.ts`](../../../bundles/runtime/runtime/src/host/domain/runner.ts)). The
measurement is `storage/v2.Health` of `sqlite`, `statvfs` of
`DORIC_STORAGE_PATH`, the current directory when unset
([`health.rs`](../../../bundles/foundation/sqlite/storage/src/health.rs)).

- At **10% free blocks or less**, or when the path cannot be measured,
  execution pauses: the run is aborted, and the Thread becomes `ready` with
  `queuePaused` and the error code `storage_low`, whose message is
  `Execution paused: storage is low or unavailable. Free disk space above 10% and resume the queue.`
  ([`storage-pause.ts`](../../../bundles/runtime/runtime/src/host/domain/storage-pause.ts),
  [`contracts/model.ts`](../../../bundles/runtime/runtime/src/contracts/model.ts)).
  Queued inputs stay accepted.
- A disk-full error pauses the same way, independently of the measurement:
  the PostgreSQL code `53100`, the operating system's `ENOSPC`, or a message
  containing either or `no space left on device`
  ([`storage-pressure.ts`](../../../bundles/runtime/runtime/src/host/domain/storage-pressure.ts)).
- Recovery never starts on its own. Free space above 10%, then resume the
  queue (`POST /threads/:id/queue/resume`); while storage is still low, the
  resume answers `409 thread_storage_low` with that message
  ([`operations/threads.ts`](../../../bundles/foundation/transport/src/host/api/operations/threads.ts),
  whose `409`, code and message come from `conflict` in
  [`api/input.ts`](../../../bundles/foundation/transport/src/host/api/input.ts);
  `resumeQueue` in [`domain/runner.ts`](../../../bundles/runtime/runtime/src/host/domain/runner.ts);
  [prompt control](../../../docs/features/prompt-control.md)).

Compose sets `DORIC_STORAGE_PATH=/var/lib/doric/data` and mounts its
`doric-data` volume there read-write ([`compose.yaml`](compose.yaml)); the
`sqlite` bundle measures the filesystem of `DORIC_STORAGE_PATH` with `statvfs`
([`health.rs`](../../../bundles/foundation/sqlite/storage/src/health.rs)).

When the disk is already full, the pause keeps the unsaved provider history
and the pause events in memory, and a resume first writes them; until they
are saved, the resume answers `409 thread_storage_low`
([`storage-pause.ts`](../../../bundles/runtime/runtime/src/host/domain/storage-pause.ts),
[`runner.ts`](../../../bundles/runtime/runtime/src/host/domain/runner.ts)).
Keep that host process alive while freeing space: a process that exits loses
what it holds in memory.

## Validation

Run each command from the repository root. The host's targets are in
[`project.json`](project.json), plus `typecheck` from the `@nx/js/typescript`
plugin of [`nx.json`](../../../nx.json).

| Command                                          | What it does and checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npx nx run doric-host:build`                    | Builds every project the host depends on, runs `build-bundles`, then compiles `src/` with `tsc` into `dist/`; a type error fails it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `npx nx run doric-host:typecheck`                | Runs `tsc --build tsconfig.json --emitDeclarationOnly` after `build` and every dependency's `typecheck`; checks `src/` only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `npx nx run doric-host:build-bundles`            | Builds every Nx project tagged `type:bundle` and stages every bundle into `dist/bundles` with `stage --dev`; never cached.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `npx nx run doric-host:test`                     | Builds the host, compiles `src/` and `tests/` into `dist-tests/` (`tsconfig.spec.json`), and runs `dist-tests/tests/*.test.js` and `dist-tests/tests/storage/*.test.js` with `node --test`; never cached.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `npx nx run doric-host:test-compose`             | T4.12 ([`tests/compose/upgrade.test.mjs`](tests/compose/upgrade.test.mjs)): a fresh 2.0.0 Compose deployment, and a 1.x volume, made by 1.x's own Compose at `4677b54c` and loaded with [`seed-v1.sql`](tests/fixtures/postgres-v1/seed-v1.sql), upgraded following the steps of [Upgrading from 1.x](#upgrading-from-1x) (building only `migrate`, after a refusal run). It needs Docker Engine with Compose v2, network access, port 3000 free and `4677b54c` in the clone, takes up to an hour, uses the project `doric-t412` and removes its containers, volumes and images; never cached. CI's `compose-upgrade` job runs it. |
| `npx nx run doric-host:migrate`                  | Runs `storage-migrate.mjs init` on the store at `DORIC_STORAGE_PATH` ([Database](#database)); it checks nothing else.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `npx nx run doric-host-e2e:e2e`                  | Runs the host workflow over `doric.api.*` on a disposable store and Docker sandbox; needs `DORIC_TEST_SANDBOX=true`, and creates a sandbox container and volume per case that creates a Project (the flow, AC3.5 and T6, a repository created through a terminal reaching `Watch` as `cwdRepo` after `GetGit`). The sandbox cases need `nft` and `CAP_NET_ADMIN` in the Docker host's network namespace and fail with `sandbox_acquisition_failed` otherwise; a failed Project stops the case with its `errorCode`.                                                                                                                |
| `npx nx run agent:test`                          | The reusable agent loop the host depends on.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `node --test scripts/tests/spawn-agent.test.mjs` | The [command-line client](#command-line-client).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

`tests/` is type-checked only by `doric-host:test`. It covers
([`tests/`](tests)): the boot and stop of the
compiled host and its startup stages over the platform boot, the bundle
composition and its order over the staged bundle processes, what a desktop
window may call (against
`bridge-exposure.snapshot.json`), the
sandbox provider choice, the Socket.IO buffer size, the
credential adapter and its reference races, the 1.x migrations over seeded
PostgreSQL schemas, the conversion of 1.x values to 2.0 messages
([`storage/persisted-json.test.ts`](tests/storage/persisted-json.test.ts)), the conversion's cut and size stops ([`storage/cut.test.ts`](tests/storage/cut.test.ts)), `check-source`, `copy` ([`storage/copy.test.ts`](tests/storage/copy.test.ts): Y1–Y14, Y13 running `storage-inspect.mjs check` on its own copy of the oversized fixture and Y14 stopping `copy` with a `Check` whose counts differ, the rollback cases R1–R2 and B1 beside a running host), `storage-inspect.mjs` ([`storage/inspect.test.ts`](tests/storage/inspect.test.ts): `get`, `keys`, `raw`, usage, `check` on a sound and on a damaged store, that it writes nothing, `keys` beside a read-write session, and redaction), the fingerprint and the heartbeat threshold ([`storage/fingerprint.test.ts`](tests/storage/fingerprint.test.ts), F1 and H1–H3), and that no log line carries a resolved secret.

The cases that boot the platform (`bundles`, `credential-adapter`,
`papercraft-library` and `reference-race`) go through [`helpers/platform.ts`](tests/helpers/platform.ts),
which boots it as the host does (`startHostPlatform`, over the staged `sqlite`,
`core`, `host-config` and the model providers) on an initialised store in a
temporary directory (`DORIC_STORAGE_PATH`, [`helpers/host.ts`](tests/helpers/host.ts)),
checks that the public listener answers, and reads and writes credentials and
configuration over `secrets/v1` and `settings/v1` with `host-config/testing`.
`reference-race` calls `host-config/v1` and `secrets/v1` as `doric` and holds a
replacement in flight with
[`helpers/held-catalog.ts`](tests/helpers/held-catalog.ts), a local server that
holds `openrouter`'s `GET /v1/models`. Only the 1.x migration's tests,
[`stage7-migration.test.ts`](tests/stage7-migration.test.ts),
[`provider-migration.test.ts`](tests/provider-migration.test.ts) and the
`check-source` cases S1–S6 of [`storage/migrate.test.ts`](tests/storage/migrate.test.ts) (S6 loads T4.12's [`seed-v1.sql`](tests/fixtures/postgres-v1/seed-v1.sql) and checks that it gives the seeded fixture's report) and the `copy` cases of [`storage/copy.test.ts`](tests/storage/copy.test.ts), Y13 and Y14 among them, need `DORIC_TEST_DATABASE_URL`, a PostgreSQL server whose role may create schemas, and skip without it; for them [`helpers/persistence-fixture.ts`](tests/helpers/persistence-fixture.ts)
creates a schema per case, applies the 1.x SQL of
[`tests/fixtures/postgres-v1/migrations/`](tests/fixtures/postgres-v1/migrations/)
in name order, records them as applied in 1.x's migrations table (its `applied` option,
by default every name of `migrationNames()`), and answers a `pg` client. Y11's argument and environment checks need no database, nor does `storage/inspect.test.ts` (the shared helpers are in [`storage/support.ts`](tests/storage/support.ts)). `DORIC_TEST_SANDBOX=true` also runs the
cases that start a sandbox. `doric-host-e2e:e2e` requires it and fails before
running any test without it
([`doric-host-e2e/project.json`](../doric-host-e2e/project.json)).
