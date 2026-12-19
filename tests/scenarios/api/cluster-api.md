---
fixtures: api-body.json
git-repo: spec-repo stable/8.9 assets/c8/rest-api:zeebe/gateway-protocol/src/main/proto/v2
---

# cluster-api: help, dry-run, --body and catalog refresh

`c8 cluster-api <resource> <verb>` calls any Orchestration Cluster API
operation; the commands are generated from the SDK's operation catalogue. The
generated operations themselves are covered by camunda/api-test-generator, so
this scenario checks the curated behaviour around them: the progressive help,
`--dry-run`, `--body` (inline JSON and `@file`), the argument errors, and
`cluster-api refresh` (`--ref`, `--reset`).

Prerequisites: no cluster (every request is a `--dry-run` preview or fails to
connect to `http://test-cluster`). The `refresh --ref` steps need `git`. The
catalog is built from `spec-repo`, a local git repository with the bundled
spec at camunda/camunda's spec path on a `stable/8.9` branch, so the result
does not depend on fetching camunda/camunda, a very large repository, over the
network. One `manual:` step fetches from https://github.com/camunda/camunda.git;
the runner neither executes nor retries it, so run it once by hand when
checking the live fetch. The fixture `api-body.json` is copied into the working directory.

## Phase 1: progressive help

### The verb lists every generated command

```sh
c8 cluster-api --help
```

```expect contains
Usage: c8ctl cluster-api <resource> <verb> [positionals] [flags]
```

```expect contains
Catalog: SDK (bundled with c8ctl).
```

```expect contains
process-instance get
```

### A resource lists its operations

```sh
c8 cluster-api process-instance --help
```

```expect contains
c8ctl cluster-api process-instance - {{*}} commands
```

```expect contains
GET /process-instances/{processInstanceKey}
```

### One operation shows its parameters

```sh
c8 cluster-api process-instance get --help
```

```expect contains
c8ctl cluster-api process-instance get <processInstanceKey>
```

```expect contains
(operation getProcessInstance)
```

```expect contains
<processInstanceKey> (required)
```

### The catalog is JSON for agents

```sh
c8 cluster-api catalog
```

```expect json
{"namespace": "cluster-api"}
```

## Phase 2: --dry-run and --body

### A get previews the request

```sh
c8 cluster-api process-instance get 2251799813685249 --dry-run
```

```expect json
{"dryRun": true, "command": "cluster-api process-instance get", "method": "GET", "url": "http://test-cluster/v2/process-instances/2251799813685249"}
```

### --body takes inline JSON

```sh
c8 cluster-api process-instances search --body '{"filter":{"state":"ACTIVE"}}' --dry-run
```

```expect json
{"method": "POST", "url": "http://test-cluster/v2/process-instances/search", "body": {"filter": {"state": "ACTIVE"}}}
```

### --body takes @file

```sh
c8 cluster-api process-instances search --body @api-body.json --dry-run
```

```expect json
{"method": "POST", "body": {"page": {"limit": 5}}}
```

### --json prints the preview on one line

```sh
c8 cluster-api process-instance get 1 --dry-run --json
```

```expect exact
{"dryRun":true,"command":"cluster-api process-instance get","method":"GET","url":"http://test-cluster/v2/process-instances/1"}
```

## Phase 3: argument errors

### An unknown command is rejected

```sh
c8 cluster-api process-instance nope
```

exit: 1

```expect contains stderr
Unknown cluster-api command: process-instance nope. Run 'c8ctl cluster-api --help' for the list.
```

### A missing path parameter is rejected

```sh
c8 cluster-api process-instance get --dry-run
```

exit: 1

```expect contains stderr
Missing <processInstanceKey> for 'cluster-api process-instance get'. Usage: c8ctl cluster-api process-instance get <processInstanceKey>
```

### --body must be JSON

```sh
c8 cluster-api process-instances search --body 'not json' --dry-run
```

exit: 1

```expect contains stderr
--body is not valid JSON
```

### --body @file must exist

```sh
c8 cluster-api process-instances search --body @missing.json --dry-run
```

exit: 1

```expect contains stderr
Cannot read --body file missing.json
```

### An operation without a body rejects --body

```sh
c8 cluster-api process-instance get 1 --body '{}' --dry-run
```

exit: 1

```expect contains stderr
'cluster-api process-instance get' does not take a request body
```

### An unreachable cluster fails with exit 1

```sh
c8 cluster-api process-instance get 1
```

exit: 1

```expect contains stderr
fetch failed (http://test-cluster/v2)
```

## Phase 4: refresh

### refresh takes one spec source

```sh
c8 cluster-api refresh --ref main --from-cluster
```

exit: 1

```expect contains stderr
Choose one spec source: --ref, --spec or --from-cluster.
```

### --ref must not be empty

```sh
c8 cluster-api refresh --ref ""
```

exit: 1

```expect contains stderr
Invalid --ref: value must not be empty
```

### An unknown ref fails

```sh
c8 cluster-api refresh --ref no-such-ref-c8ctl-scenario --repo {{cwdUrl}}/spec-repo
```

exit: 1

```expect contains stderr
Cannot fetch the spec of {{cwdUrl}}/spec-repo at 'no-such-ref-c8ctl-scenario'
```

### --from-cluster needs a reachable cluster

```sh
c8 cluster-api refresh --from-cluster
```

exit: 1

```expect contains stderr
Cannot reach http://test-cluster
```

### --ref builds the catalog from a release branch

```sh
c8 cluster-api refresh --ref stable/8.9 --repo {{cwdUrl}}/spec-repo
```

```expect contains
cluster-api catalog refreshed from {{cwdUrl}}/spec-repo@stable/8.9
```

### The help names the refreshed catalog

```sh
c8 cluster-api --help
```

```expect contains
Catalog: refreshed from {{cwdUrl}}/spec-repo@stable/8.9
```

### manual: --ref fetches a release branch of camunda/camunda

The one check that fetches over the network. Automated coverage of `--ref`
uses the local spec repository above, so a slow fetch of camunda/camunda
cannot fail the run; a person runs this once against the real repository.

```sh
c8 cluster-api refresh --ref stable/8.9
```

It prints `cluster-api catalog refreshed from https://github.com/camunda/camunda.git@stable/8.9`.

### --reset restores the SDK catalog

```sh
c8 cluster-api refresh --reset
```

```expect contains
Dropped the refreshed cluster-api catalog; the SDK catalog is in use again
```

### --reset with nothing refreshed is a no-op

```sh
c8 cluster-api refresh --reset --json
```

```expect json stderr
{"status": "success", "message": "No refreshed cluster-api catalog; the SDK catalog is in use"}
```
