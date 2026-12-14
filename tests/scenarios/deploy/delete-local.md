# Deleting process definitions and resources: arguments and errors

`c8 delete pd <key>` deletes one process definition version;
`c8 delete pd --processDefinitionId <id>` deletes every version of a process
(optionally of one `--tenantId`). `c8 delete resource <key>` deletes any
deployed resource (decision requirements, form, process definition, ...).
`--deleteHistory` also deletes the historic data (Camunda 8.9+).

This scenario checks the argument handling and the requests (`--dry-run`); the
deletions against a cluster are in `deploy-cluster.md`.

Prerequisites: none (no cluster is contacted).

## Phase 1: dry-run

### Delete one process definition version by key

```sh
c8 delete pd 2251799813685249 --dry-run
```

```expect json
{"dryRun": true, "command": "delete process-definition", "method": "POST", "url": "http://test-cluster/v2/resources/2251799813685249/deletion"}
```

### --deleteHistory is sent in the body

```sh
c8 delete pd 2251799813685249 --deleteHistory --dry-run
```

```expect json
{"url": "http://test-cluster/v2/resources/2251799813685249/deletion", "body": {"deleteHistory": true}}
```

### Delete every version of a process ID in a tenant

The definitions are searched first, then each one is deleted.

```sh
c8 delete pd --processDefinitionId order-process --tenantId tenant-a --dry-run
```

```expect json
{"command": "delete process-definition", "requests": [{"url": "http://test-cluster/v2/process-definitions/search", "body": {"filter": {"processDefinitionId": "order-process", "tenantId": "tenant-a"}}}, {"url": "http://test-cluster/v2/resources/%7BprocessDefinitionKey%7D/deletion"}]}
```

### Delete a resource by key

```sh
c8 delete resource 2251799813686001 --dry-run
```

```expect json
{"dryRun": true, "command": "delete resource", "method": "POST", "url": "http://test-cluster/v2/resources/2251799813686001/deletion"}
```

### Delete a resource with its history

```sh
c8 delete resource 2251799813686001 --deleteHistory --dry-run
```

```expect json
{"url": "http://test-cluster/v2/resources/2251799813686001/deletion", "body": {"deleteHistory": true}}
```

## Phase 2: errors

### delete pd without a key or process ID

```sh
c8 delete pd
```

exit: 1

```expect contains stderr
Process definition key or --processDefinitionId required.
```

### delete pd with both a key and a process ID

```sh
c8 delete pd 2251799813685249 --processDefinitionId order-process
```

exit: 1

```expect contains stderr
Pass either a process definition key or --processDefinitionId, not both
```

### --tenantId needs --processDefinitionId

```sh
c8 delete pd 2251799813685249 --tenantId tenant-a
```

exit: 1

```expect contains stderr
--version and --tenantId only apply with --processDefinitionId, not with a process definition key
```

### --version must be a positive integer

```sh
c8 delete pd --processDefinitionId order-process --version 0
```

exit: 1

```expect contains stderr
Invalid --version: it must be a positive integer
```

### delete resource without a key

```sh
c8 delete resource
```

exit: 1

```expect contains stderr
✗ Resource key required. Usage: c8 delete resource <key>
```

### manual: A key that is not a number

```sh
c8 delete pd abc
```

Known bug https://github.com/camunda/c8ctl/issues/1244: today this prints
`Unexpected error` with a stack trace. Expected: a one-line error naming the
invalid key (`Invalid pattern for ProcessDefinitionKey: 'abc'`), no stack
trace, exit code 1.

### The cluster cannot be reached

```sh
c8 delete resource 2251799813686001
```

exit: 1

```expect contains stderr
✗ Failed to delete resource
```
