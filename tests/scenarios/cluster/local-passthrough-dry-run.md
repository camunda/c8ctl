# Preview cluster secrets and physical-tenants without side effects

`c8 cluster secrets` and `c8 cluster physical-tenants` pass their arguments to
the installed Camunda 8 Run. With `--dry-run` they only print the command they
would run: a `--c8-version` alias such as `stable` is resolved for the preview,
but the resolved mapping is not stored, so the next `c8 cluster start stable`
is not changed by a preview.

Prerequisites: none for the automated steps (they use `--dry-run` and nothing
is installed). The manual step needs network access.

### secrets dry-run previews the passthrough

```sh
c8 cluster secrets --c8-version stable list --dry-run
```

```expect json
{"dryRun": true, "command": "cluster secrets", "args": ["list"]}
```

### physical-tenants dry-run previews the passthrough

```sh
c8 cluster physical-tenants --c8-version stable list --dry-run
```

```expect json
{"dryRun": true, "command": "cluster physical-tenants", "args": ["list"]}
```

### secrets dry-run rejects an invalid --c8-version

```sh
c8 cluster secrets --c8-version '../x' list --dry-run
```

exit: 1

```expect contains stderr
Invalid version string: "../x"
```

```expect not-contains stderr
    at 
```

```expect not-contains
dryRun
```

### secrets rejects an invalid --c8-version

```sh
c8 cluster secrets --c8-version '../x' list
```

exit: 1

```expect contains stderr
Invalid version string: "../x"
```

```expect not-contains stderr
    at 
```

```expect not-contains
dryRun
```

### physical-tenants dry-run rejects an invalid --c8-version

```sh
c8 cluster physical-tenants --c8-version '../x' list --dry-run
```

exit: 1

```expect contains stderr
Invalid version string: "../x"
```

```expect not-contains stderr
    at 
```

```expect not-contains
dryRun
```

### physical-tenants rejects an invalid --c8-version

```sh
c8 cluster physical-tenants --c8-version '../x' list
```

exit: 1

```expect contains stderr
Invalid version string: "../x"
```

```expect not-contains stderr
    at 
```

```expect not-contains
dryRun
```

### manual: a dry-run does not store the alias mapping

```sh
c8 cluster secrets --c8-version stable list --dry-run
```

Note the content of `alias-stable.resolved` in the c8run cache directory (or
that it is missing) before running the command. After it, the file is
unchanged (or still missing). The same holds for `c8 cluster physical-tenants`.
