# Start a local cluster without Connectors

`c8 cluster start --disable-connectors` starts Camunda 8 Run without its
bundled Connectors runtime, for example to run your own. c8run supports the
flag from Camunda 8.10, so c8ctl rejects it for older versions before it
downloads or launches anything.

Prerequisites: none for the automated steps (they use `--dry-run` or fail
before any download). The manual step needs Java and network access.

### dry-run on a supported version previews the flag

```sh
c8 cluster start 8.10.1 --disable-connectors --dry-run
```

```expect contains
"args":["start","--disable-connectors"]
```

### an older version is rejected

```sh
c8 cluster start 8.9.3 --disable-connectors --dry-run
```

exit: 1

```expect contains stderr
requires Camunda 8 Run 8.10 or newer
```

```expect not-contains
dryRun
```

### the flag is start-only

```sh
c8 cluster stop --disable-connectors
```

exit: 1

```expect contains stderr
--disable-connectors can only be used with the start subcommand
```

### manual: Camunda starts without Connectors

```sh
c8 cluster start 8.10 --disable-connectors
```

The cluster starts and `c8 cluster status` reports it running, but no
Connectors process is started (nothing listens on the Connectors port 8086,
and the c8run log shows no Connectors startup). Stop it with `c8 cluster stop`.
