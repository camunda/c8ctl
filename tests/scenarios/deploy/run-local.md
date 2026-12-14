---
fixtures: simple.bpmn, deploy-scenario
---

# c8 run: arguments and errors without a cluster

`c8 run <file.bpmn>` deploys a BPMN file and starts an instance of its process
(`--variables` sets the instance's variables, `--businessId` its Business ID,
Camunda 8.9+). Only `.bpmn` files can be run unless `--force` is given.

This scenario checks the argument handling and the dry-run preview; the run
against a cluster is in `deploy-cluster.md` and
`../process-instance/deploy-run-get.md`.

Prerequisites: none (no cluster is contacted).

## Phase 1: help

### Help for run lists its flags

```sh
c8 help run
```

```expect contains
--variables <variables>
```

```expect contains
--businessId <businessId>
```

```expect contains
--force
```

## Phase 2: dry-run

### The preview lists the deployment and the instance creation

```sh
c8 run simple.bpmn --variables '{"orderId":"A-1"}' --businessId order-123 --dry-run
```

```expect json
{"dryRun": true, "command": "run", "requests": [{"method": "POST", "url": "http://test-cluster/v2/deployments"}, {"method": "POST", "url": "http://test-cluster/v2/process-instances", "body": {"businessId": "order-123"}}]}
```

```expect contains
orderId
```

### --force accepts a file that is not BPMN

The extension check is skipped, so `run` goes on to read the file and fails
only when it finds no BPMN process in it (before any request is sent).

```sh
c8 run deploy-scenario/approval.dmn --force
```

exit: 1

```expect contains stderr
Could not extract process ID from BPMN file
```

## Phase 3: errors

### No file

```sh
c8 run
```

exit: 1

```expect contains
Usage: c8ctl run <path>
```

### A file that does not exist

```sh
c8 run missing.bpmn
```

exit: 1

```expect contains stderr
✗ Failed to run
```

```expect contains stderr
no such file or directory, open 'missing.bpmn'
```

### A file that is not BPMN

```sh
c8 run deploy-scenario/approval.dmn
```

exit: 1

```expect contains stderr
run requires a .bpmn file (got ".dmn"). Use "c8 deploy" for other resource types, or --force to override.
```

### Invalid JSON in --variables

The variables are checked before anything is deployed.

```sh
c8 run simple.bpmn --variables '{oops'
```

exit: 1

```expect contains stderr
Invalid JSON for variables
```

### The cluster cannot be reached

```sh
c8 run simple.bpmn
```

exit: 1

```expect contains stderr
✗ Failed to run
```
