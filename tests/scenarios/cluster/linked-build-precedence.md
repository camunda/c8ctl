# A linked local build wins for rolling versions and aliases on start

`c8 cluster start` prefers a linked local c8run build (`cluster install --from`)
over a downloaded install when the version is a rolling minor line (`8.10`) or an
alias whose target is in that line (`alpha`). `stable` never selects a linked
prerelease build, and `cluster delete` / `cluster purge` keep targeting the
downloaded install, even when the Download Center is unreachable.

Prerequisites: a local c8run build directory (with its `c8run` launcher) whose
version is a prerelease in the current alpha line, e.g. `8.10.0-SNAPSHOT`, and
the rolling `8.10` downloaded (`c8 cluster install 8.10`).

### manual: a rolling minor start previews the linked build

```sh
c8 cluster start 8.10 --dry-run
```

After `c8 cluster install --from <build dir> --as 8.10.0-SNAPSHOT`, the preview
names c8run `8.10.0-SNAPSHOT` (linked), not the downloaded `8.10`.

### manual: an alias start previews the linked build

```sh
c8 cluster start alpha --dry-run
```

The preview names c8run `8.10.0-SNAPSHOT`. `c8 cluster start stable --dry-run`
names the downloaded `8.10` instead.

### manual: delete keeps targeting the download when offline

```sh
c8 cluster delete alpha --dry-run
```

With the network disconnected and no `alias-alpha.resolved` in the c8run cache,
the preview names the downloaded `8.10`, not the linked build.
