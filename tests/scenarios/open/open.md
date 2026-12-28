---
env: CAMUNDA_BASE_URL=http://localhost:8080/v2
profile: staging http://staging.example.com:8080/v2
profile: plain http://host:8080
profile: slash http://host:8080/v2/
---

# c8 open

`c8 open <app>` opens a Camunda web application (Operate, Tasklist, Web
Modeler, Optimize) in the default browser. The URL is derived from the
cluster's base URL: the `/v2` suffix and trailing slashes are dropped and the
application name is appended.

Ported from the manual test plan in https://github.com/camunda/c8ctl/issues/195.
Every step that can be checked with `--dry-run` is automated; opening a real
browser is `manual:`.

Prerequisites: none (no cluster is contacted). The scenario sets
`CAMUNDA_BASE_URL=http://localhost:8080/v2` and three profiles: `staging`,
`plain` (base URL without a version suffix) and `slash` (with a trailing slash).

## Phase 1: help and discovery

### Main help lists open

```sh
c8 help
```

```expect contains
Deploy & dev loop{{*}}open
```

### Help for open shows the apps

```sh
c8 help open
```

```expect contains
operate
```

```expect contains
tasklist
```

```expect contains
modeler
```

```expect contains
optimize
```

### Help for one app shows its flags

```sh
c8 open operate --help
```

```expect contains
--profile <profile>
```

### JSON help has an open entry

```sh
c8 help --json
```

```expect json
{"children": [{"name": "open"}]}
```

## Phase 2: error handling

### No application

```sh
c8 open
```

exit: 1

```expect contains
Available resources:
  operate, tasklist, modeler, optimize
```

### Unknown application

```sh
c8 open console
```

exit: 1

```expect contains stderr
Available: operate, tasklist, modeler, optimize
```

### Application names are case-sensitive

```sh
c8 open OPERATE
```

exit: 1

```expect contains stderr
Available: operate, tasklist, modeler, optimize
```

## Phase 3: dry-run derives the URL

### Operate

```sh
c8 open operate --dry-run
```

```expect contains
http://localhost:8080/operate
```

### Tasklist

```sh
c8 open tasklist --dry-run
```

```expect contains
http://localhost:8080/tasklist
```

### Modeler

```sh
c8 open modeler --dry-run
```

```expect contains
http://localhost:8080/modeler
```

### Optimize

```sh
c8 open optimize --dry-run
```

```expect contains
http://localhost:8080/optimize
```

## Phase 4: profile support

### A profile's base URL is used

```sh
c8 open operate --dry-run --profile=staging
```

```expect contains
http://staging.example.com:8080/operate
```

### A base URL without a version suffix is refused

The URL can only be derived from a self-managed base URL that ends in `/v<n>`.

```sh
c8 open operate --dry-run --profile=plain
```

exit: 1

```expect contains stderr
Cannot derive operate URL from base URL: http://host:8080/.
```

### A base URL with a trailing slash

```sh
c8 open operate --dry-run --profile=slash
```

```expect contains
http://host:8080/operate
```

### An unknown profile is an error

```sh
c8 open operate --dry-run --profile=nonexistent
```

exit: 1

```expect contains stderr
Profile 'nonexistent' not found.
```

## Phase 5: environment variable override

### CAMUNDA_BASE_URL picks the cluster

```sh
CAMUNDA_BASE_URL=http://my-cluster:8080/v2 c8 open operate --dry-run
```

```expect contains
http://my-cluster:8080/operate
```

### An HTTPS base URL

```sh
CAMUNDA_BASE_URL=https://camunda.example.com/v2 c8 open tasklist --dry-run
```

```expect contains
https://camunda.example.com/tasklist
```

### JSON output

In JSON mode the message is an info record on stderr, and stdout stays empty.

```sh
c8 open operate --dry-run --json
```

```expect json stderr
{"status": "info", "message": "Opening operate at: http://localhost:8080/operate"}
```

```expect exact
```

## Phase 6: browser launch

### manual: Operate opens in the default browser

```sh
c8 open operate
```

The default browser opens `http://localhost:8080/operate` (macOS `open`,
Linux and WSL `xdg-open`, Windows `start`).

### manual: Tasklist opens in the default browser

```sh
c8 open tasklist
```

The default browser opens Tasklist.

### manual: Modeler opens in the default browser

```sh
c8 open modeler
```

The default browser opens Web Modeler.

### manual: Optimize opens in the default browser

```sh
c8 open optimize
```

The default browser opens Optimize.
