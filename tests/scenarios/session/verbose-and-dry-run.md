---
profile: dead http://127.0.0.1:1/v2
---

# --verbose and --dry-run

Two global flags that change how any command runs. `--dry-run` prints the
request a command would send (method, URL and body) and sends nothing.
`--verbose` (https://github.com/camunda/c8ctl/issues/193) prints the details
of an error, including its stack trace, instead of the one-line hint to run
with `--verbose`.

Prerequisites: none. The scenario's `CAMUNDA_BASE_URL` is the unreachable
`http://test-cluster/v2`, so a dry run that sent its request would fail.

## --dry-run

### A dry run prints the request and sends nothing

```sh
c8 list pi --dry-run
```

```expect json
{"dryRun": true, "command": "list process-instances", "method": "POST", "url": "http://test-cluster/v2/process-instances/search", "body": {"filter": {"state": "ACTIVE"}}}
```

### A dry run with --json prints one JSON line

```sh
c8 list pi --dry-run --json
```

```expect contains
{"dryRun":true,"command":"list process-instances"
```

## --verbose

### Without --verbose, an error is one line and a hint

```sh
c8 use profile nope
```

exit: 1

```expect contains stderr
Profile 'nope' not found
```

```expect not-contains stderr
    at 
```

### manual: The --verbose hint goes to stderr

```sh
c8 use profile nope
```

Without `--verbose`, the hint `For more details on the error, run with the
--verbose flag` is a diagnostic, so it is printed on stderr with the error,
and stdout stays empty. Known bug: in text mode the hint is printed on stdout
(https://github.com/camunda/c8ctl/issues/1254).

### With --verbose, the error shows its stack trace

```sh
c8 --verbose use profile nope
```

exit: 1

```expect contains stderr
Error: Profile 'nope' not found
```

```expect contains stderr
    at 
```

```expect not-contains stderr
run with the --verbose flag
```

### --verbose works after the command too

```sh
c8 use profile nope --verbose
```

exit: 1

```expect contains stderr
Error: Profile 'nope' not found
```

### A connection error without --verbose names the URL

```sh
c8 list pi --profile dead
```

exit: 1

```expect contains stderr
Failed to list process instance
```

```expect contains stderr
http://127.0.0.1:1/v2
```

### manual: --verbose prints the SDK's HTTP details

```sh
c8 list pi --verbose
```

Against a cluster: besides the result, stderr shows the SDK's debug log
(`[camunda-sdk][debug]` lines with the hydrated configuration, secrets
redacted, and each request and response).
