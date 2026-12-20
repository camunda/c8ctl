# c8 cluster (local cluster)

`c8 cluster` downloads, starts, stops and inspects a local Camunda 8 cluster
run by Camunda 8 Run (c8run): `start`, `stop`, `status`, `logs`, `list`,
`list-remote`, `install`, `delete`, `purge`, `secrets` and
`physical-tenants`. The plan for the local cluster is
https://github.com/camunda/c8ctl/issues/192.

Prerequisites: none for the automated steps. The scenario's `HOME` is empty,
so no version is installed. The status, stop and logs checks probe
localhost:9600, which answers when any local cluster runs (the integration
jobs run one), so they are manual. Starting a real cluster (with or
without a values file), another port and its logs stay manual on purpose:
the download is several hundred MB, it needs Java, and localhost:9600 is
shared with the integration jobs' cluster.

## Phase 1: an empty machine

### manual: Status without a cluster

```sh
c8 cluster status
```

```expect contains
Cluster status: stopped
```

```expect contains
Start with: c8ctl cluster start
```

### No versions installed

```sh
c8 cluster list
```

```expect contains
No versions installed locally.
```

```expect contains
Version aliases:
```

### manual: Stop without a cluster

```sh
c8 cluster stop
```

```expect contains stderr
No cluster is currently running.
```

### manual: Logs without a cluster

```sh
c8 cluster logs
```

```expect contains stderr
No cluster is currently running.
```

## Phase 2: error handling

### install needs a version

```sh
c8 cluster install
```

exit: 1

```expect contains stderr
Please specify a version. Example: c8ctl cluster install stable
```

### delete needs a version

```sh
c8 cluster delete
```

exit: 1

```expect contains stderr
Please specify a version. Example: c8ctl cluster delete 8.8
```

### Deleting a version that is not installed

```sh
c8 cluster delete 8.1
```

```expect contains stderr
Version 8.1 is not installed locally.
```

### Purging a version that is not installed

```sh
c8 cluster purge 8.8
```

exit: 1

```expect contains stderr
Version 8.8 is not installed locally.
```

### An invalid port

```sh
c8 cluster start --port abc
```

exit: 1

```expect contains stderr
Invalid value for --port: "abc". Use an integer between 1 and 65535.
```

### An unknown subcommand

```sh
c8 cluster bogus
```

exit: 1

```expect contains stderr
Unknown subcommand "bogus".
```

```expect contains
Usage:
```

## Phase 3: a real cluster

### manual: Start the stable version

```sh
c8 cluster start
```

Camunda 8 Run is downloaded on first run and started; the command returns once
the cluster is healthy and prints the connection details. `c8 cluster status`
then shows `running`.

### manual: Start on another port

```sh
c8 cluster start --port 9091
```

The REST API answers on `http://localhost:9091/v2`.

### manual: Logs

```sh
c8 cluster logs
```

The cluster's log output streams until Ctrl+C.

### manual: Remote versions

```sh
c8 cluster list-remote
```

The versions on the download server are listed.

### manual: Install, list and delete a version

```sh
c8 cluster install 8.8
```

The version is downloaded without starting. `c8 cluster list` shows it, and
`c8 cluster delete 8.8` removes it again.

### manual: Link a local c8run build

```sh
c8 cluster install --from ~/src/camunda/c8run --as 8.10.0
```

`c8 cluster list` shows `8.10.0` as linked; deleting it never deletes the
source directory.

### manual: Secrets

```sh
c8 cluster secrets set OPENAI_API_KEY
```

The value is prompted without echo; `c8 cluster secrets list` shows the name
only.

### manual: Physical tenants (Camunda 8.10+)

```sh
c8 cluster start 8.10 --physical-tenants sales,hr
```

Both physical tenants start for this run.

### manual: Stop and purge

```sh
c8 cluster stop --purge
```

The cluster stops and its runtime data is deleted; the next start is fresh.

### manual: Incomplete stop with a pidfile-only survivor

Start a cluster, then start a second process whose PID is only in a c8run
pidfile (no c8ctl start record), and make the recorded process ignore the stop
signal so the stop is incomplete.

```sh
c8 cluster stop
```

The command exits non-zero. Its retry message names the recorded survivor and
still lists the pidfile-only survivor: its PID, the manual kill command for it
and the hint to remove the stale pidfile. Running `c8 cluster stop` again does
not signal the pidfile-only process.
