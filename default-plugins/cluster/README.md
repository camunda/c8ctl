# c8ctl-plugin-cluster

A default [c8ctl](https://github.com/camunda/c8ctl) plugin that provides an opinionated way to download, start, stop, and inspect a local Camunda 8 cluster using [c8run](https://docs.camunda.io/docs/self-managed/setup/deploy/local/c8run/).

## Usage

```bash
# Start with a specific version
c8ctl cluster start 8.9.0-alpha5

# Start using a version alias
c8ctl cluster start stable
c8ctl cluster start alpha

# Start with a major.minor version (rolling release)
c8ctl cluster start 8.9

# Starting without specifying a version defaults to stable
c8ctl cluster start

# Start with debug output (streams raw c8run logs)
c8ctl cluster start --debug

# Serve Camunda HTTP on another port (when 8080 is taken)
c8ctl cluster start --port 9091

# Stop the running cluster (works offline: uses only local installs and pidfiles)
c8ctl cluster stop

# Check whether a cluster is running and see connection details
c8ctl cluster status

# Stream log output from the running cluster
c8ctl cluster logs

# List locally cached versions and available aliases
c8ctl cluster list

# List all versions available on the remote download server
c8ctl cluster list-remote

# Download a version without starting it
c8ctl cluster install 8.8

# Remove a locally cached version to reclaim disk space
c8ctl cluster delete 8.8
```

## Using a locally built c8run

c8run developers can run c8ctl against their own build instead of a download:

```bash
c8ctl cluster install --from ~/src/camunda/c8run --as 8.10.0
c8ctl cluster list                 # 8.10.0  (linked → /home/me/src/camunda/c8run)
c8ctl cluster start 8.10.0
c8ctl cluster delete 8.10.0        # removes only the link
```

`install --from` links the directory into the cache as `c8run-<version>` (a
symlink; `--as` defaults to the directory name when it is a version). A linked
build is used as-is: `install` and `start` never download over or update it,
`purge` and `stop --purge` refuse to delete its runtime data, and `delete`
removes only the link, never the build directory.

`start` with a rolling spec or alias prefers a linked build in the line it
resolves to, over a download: `start 8.10` and `start alpha` (when `alpha` is
8.10) launch a linked `8.10` or, failing that, the highest linked `8.10.x`
(e.g. `8.10.0-SNAPSHOT`). `stable` never picks a linked prerelease. Other
commands (`install`, `delete`, `purge`) keep resolving to the released version.
Symlinks created by hand in the cache are treated the same way.

## Physical tenants

For physical tenants (supporting Camunda 8.10+ builds):

```bash
c8ctl cluster physical-tenants --c8-version 8.10 add sales
c8ctl cluster start 8.10
c8ctl cluster physical-tenants list
c8ctl cluster secrets --physical-tenant sales set OPENAI_API_KEY
c8ctl cluster physical-tenants remove sales --yes
# Or choose physical tenants for one start only:
c8ctl cluster start 8.10 --physical-tenants sales,hr
```

`cluster physical-tenants` delegates to the selected installed c8run, following the same version selection and terminal behavior as `cluster secrets`. `cluster secrets --physical-tenant <id>` (or `--physical-tenant=<id>`) scopes secrets to one physical tenant. The command and selector are forwarded unchanged. These are distinct from logical tenants (`c8ctl list tenants`, `c8ctl use tenant`). c8run owns physical tenant configuration and storage. See [local physical tenants](../../docs/getting-started.md#local-physical-tenants) for authentication, profiles, relative paths, and limitations.

## Version aliases

The `stable` and `alpha` aliases are resolved dynamically by querying the
[Camunda Download Center](https://downloads.camunda.cloud/release/camunda/c8run/).
This means you always get the latest available version without waiting for a
plugin update.

| Alias    | Resolves to |
|----------|-------------|
| `stable` | Highest minor release that is GA (e.g. `8.10`) |
| `alpha`  | Highest minor release overall (e.g. `8.10-alpha1`) |

A `<major>.<minor>` version like `8.8` or `8.9` is also treated as a rolling
release — the download server's `8.8/` directory is updated in-place with new
patch releases.

### `start` vs `install` update behavior

- **Version selection:** `--c8-version <version>` works for every subcommand (`start`, `install`, `secrets`, `physical-tenants`, …). `start`, `install`, `delete` and `purge` also accept the version as a positional argument (`c8ctl cluster start 8.10`), as an alias for the flag.
- **`start`** uses the local version if available. The *"c8run X is already installed"* notice is only printed with `--verbose`. A non-blocking remote check runs in the background — if a newer rolling release exists, a hint is printed (e.g. *"A newer server version is available. Install it with: c8ctl cluster install 8.9"*). If the network is unreachable, the hint is silently skipped. When starting a named alias (`stable`, `alpha`) whose newer target is already installed (e.g. via `c8ctl cluster install 8.10`), the check instead updates the cached alias so the next `start` uses that version, without downloading anything. If `start` fails, c8ctl waits up to one second for these checks before exiting, so the hint is not lost.
- **`install`** always checks the remote for a newer rolling release (via ETag comparison) and re-downloads if one is available.

If the download server is unreachable, the aliases fall back to the values
shipped in the plugin's `package.json`.

`stable` never launches a prerelease build. If the install for its version
still holds an alpha build (for example, a `8.11` install made through `alpha`
before 8.11 went GA), `start` and `install` download the GA build and replace
it. The GA build is extracted and checked in a staging directory first, so if
the download or extraction fails, the archive still holds a prerelease, or
another c8ctl has started that build in the meantime, the alpha build is kept.
When the download fails, the error says that only a prerelease build is
installed. A prerelease build that has cluster data, or an install that has
lost its launcher but still holds data, is never replaced automatically,
because that would delete the data: keep using a prerelease build with
`c8ctl cluster start <version>`, or run `c8ctl cluster purge <version>` first.

### Resilient running-state tracking

A running cluster is tracked both by c8run's own `.process` pidfiles (which live
inside the version's install directory) **and** by a durable PID record kept at
the cache root (`cluster.pids`). Because that record survives the version's
install directory being replaced, upgraded, or removed while the cluster is
still running, `cluster status` and `cluster stop` continue to see the live
process — where they previously reported the cluster as *stopped* and left the
process orphaned on its ports. To prevent orphaning in the first place, `delete`
and a rolling `install` refuse to **remove the install directory** of a version
whose instance is still running, and `purge` refuses to **delete the runtime
data** of a running version — note that `purge` only clears runtime/history data
and always leaves the install directory itself in place. Stop the cluster first.
If a process does end up orphaned (e.g. the directory was removed outside
c8ctl), `cluster stop` terminates it directly using the recorded PID.

When `cluster start` exits nonzero with surviving Camunda or connector processes,
the PID record also retains the failed startup outcome. `cluster status` reports
**`running after failed startup`**, even if the shared health endpoint responds:
that response does not establish readiness of every physical tenant. Review the
startup error or c8run logs, then run `c8ctl cluster stop` before retrying. The
original startup exit code is preserved. Stop clears the record once all recorded
processes are gone; a successful start replaces any stale failure metadata.
This also applies when c8run exits successfully but c8ctl's readiness check times
out: `cluster start` exits 1 and retains the failed startup outcome. Retrying
while processes survive without an active marker exits 1 without launching a new
instance or replacing the recovery record.

Without a known failed startup, live processes lacking an active marker are
reported as **`running (untracked)`**, with neutral recovery guidance. Both text
and JSON status include instructions to stop the surviving processes.

`cluster stop` signals a process itself only when the PID record written by
`cluster start` proves c8ctl owns it (the process start signature matches). For
an untracked cluster it runs c8run's own `stop`. If processes survive that,
`cluster stop` exits 1 and lists their PIDs with the command to stop them
manually (`kill`, or `taskkill` on Windows).

## How it works

1. **Download**: Automatically downloads the correct c8run binary for your platform from the Camunda Download Center
2. **Cache**: Stores downloaded binaries in a platform-specific cache directory
3. **Start**: Launches c8run in the background and waits for the cluster to become healthy
4. **Stop**: Gracefully shuts down the running cluster
5. **Status**: Reports whether a cluster is running by checking the active marker file, the durable PID record (`cluster.pids`), and the live health endpoint — so it still detects a cluster whose install directory was replaced or removed while running
6. **Logs**: Streams log output (camunda.log, connectors.log) from the running cluster using `tail -f`
7. **List**: Shows all locally cached versions and the current resolved values of available version aliases
8. **List-remote**: Queries the Camunda Download Center and displays all available versions
9. **Install**: Downloads a specific version without starting it, useful for pre-caching
10. **Delete**: Removes a locally cached version to reclaim disk space

### Cache locations

| Platform | Path |
|----------|------|
| macOS    | `~/Library/Caches/c8run/` |
| Linux    | `~/.cache/c8run/` |
| Windows  | `%LOCALAPPDATA%\c8run\cache\` |

Set `C8RUN_CACHE_DIR` environment variable to override.

### Concurrent commands

`cluster start`, `install`, `delete` and `purge` hold a per-version lock file (`c8run-<version>.lock` in the cache directory) while they change or launch an installation. A second command for the same version waits briefly (2 seconds, override with `C8CTL_CLUSTER_LOCK_WAIT_MS`) and then fails with the PID of the process holding the lock, so an install or delete can never remove a version that another `cluster start` is still bringing up. A lock left behind by a process that crashed is detected (its PID is gone or was reused) and taken over automatically.

### Download interruptions

The c8run archive is several hundred MB. If the connection drops, `c8ctl cluster start` and `c8ctl cluster install` retry up to three times and resume from where the download stopped when the server supports it. A resumable partial is kept in the cache across command invocations and resumed only when its saved ETag or Last-Modified validator still matches; otherwise c8ctl explains why it restarts from zero. An attempt that receives no data for 60 seconds is aborted and retried. A very slow download emits one warning with an estimated completion time and options to try. If the download still fails, the error names the cause and suggests what to try:

- Behind a proxy, set `HTTPS_PROXY` together with `NODE_USE_ENV_PROXY=1` (Node.js 22.21+ or 24.5+).
- Set `C8CTL_C8RUN_DOWNLOAD_URL` to download from a mirror with the same layout as the Camunda Download Center.
- Add `--verbose` to print HTTP details for each download attempt: request and response headers, timing, throughput, and the full error cause chain.

The C8Run release folders do not publish a checksum manifest, so c8ctl cannot compare the downloaded archive against a release hash.

## Physical-tenant verification

The opt-in integration test owns the local cluster lifecycle and needs an installed c8run build with physical-tenant CLI support. Run it separately from the general integration suite, with no other cluster running and a dedicated cache containing that distribution:

```bash
C8RUN_CACHE_DIR=/path/to/scratch-cache \
C8CTL_PHYSICAL_TENANTS_VERSION=8.10.1 \
node --experimental-strip-types --test tests/integration/physical-tenants.test.ts
```

Set the version to the actual installed cache version. The test uses temporary tenant/secrets/profile files, validates authenticated profile routing and deployment isolation, restarts the cluster, and stops it on completion. Its tenant's engine data remains in the dedicated cache. The normal unit suite tests forwarding and failure handling without downloading or launching Java.

## Supported platforms

- macOS (x86_64, aarch64)
- Linux (x86_64)
- Windows (x86_64)

These are the platforms the Camunda Download Center publishes Camunda 8 Run for. On any other platform, such as Linux or Windows on arm64, `c8 cluster install` and `c8 cluster start` stop with an explanation instead of downloading. To use your own build, set `C8CTL_C8RUN_DOWNLOAD_URL` to a mirror with the same layout that hosts it.

## License

MIT
