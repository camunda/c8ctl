# Process definition requests and argument checks

What `search`, `get`, `suspend`, `resume` and `delete` send for process
definitions, and how they reject arguments that don't fit together. Every
step uses `--dry-run` or fails before any request, so no cluster is needed.

## Search

### list pd sends the ID, name and key filters

`--bpmnProcessId`, `--id` and `--processDefinitionId` are the same filter.

```sh
c8 list pd --bpmnProcessId order-process --name "Order*" --key 2251799813685249 --dry-run
```

```expect json
{"dryRun": true, "command": "list process-definitions", "method": "POST", "url": "http://test-cluster/v2/process-definitions/search", "body": {"filter": {"processDefinitionId": "order-process", "name": {"$like": "Order*"}, "processDefinitionKey": "2251799813685249"}}}
```

### list pd --id is the process ID filter

```sh
c8 list pd --id order-process --dry-run
```

```expect json
{"body": {"filter": {"processDefinitionId": "order-process", "isLatestVersion": true}}}
```

### list pd --processDefinitionId is the process ID filter

```sh
c8 list pd --processDefinitionId order-process --dry-run
```

```expect json
{"body": {"filter": {"processDefinitionId": "order-process"}}}
```

### list pd --iid and --iname filter case-insensitively

The case-insensitive filters run on the results, so the request has no
filter for them; `--sortBy`, `--asc`, `--desc` and `--limit` shape the
results too.

```sh
c8 list pd --iid ORDER-PROCESS --iname "*order*" --sortBy Version --asc --limit 5 --dry-run
```

```expect json
{"command": "list process-definitions", "body": {"filter": {}}}
```

```expect not-contains
ORDER-PROCESS
```

### list pd --newest --allVersions sorts newest first

Without `--newest`, `list pd` sends no sort and keeps the server's order. The
API rejects this sort for the latest versions only, so without `--allVersions`
c8ctl sorts the results itself.

```sh
c8 list pd --newest --allVersions --limit 5 --dry-run
```

```expect json
{"command": "list process-definitions", "body": {"sort": [{"field": "version", "order": "DESC"}, {"field": "processDefinitionKey", "order": "DESC"}]}}
```

### list pd --desc is accepted

```sh
c8 list pd --sortBy Version --desc --dry-run
```

```expect json
{"command": "list process-definitions"}
```

### list pd rejects --between and --dateField

Process definitions have no date field, so the flags are rejected before any
request instead of being dropped.

```sh
c8 list pd --between 2024-01-01..2024-12-31 --dateField creationTime --dry-run
```

exit: 1

```expect contains stderr
--between and --dateField cannot be used with process definitions
```

## List

### list pd lists the latest version of each definition of the tenant

```sh
c8 list pd --dry-run
```

```expect json
{"command": "list process-definitions", "method": "POST", "url": "http://test-cluster/v2/process-definitions/search", "body": {"filter": {"tenantId": "<default>", "isLatestVersion": true}}}
```

### list pd --allVersions lists every version

```sh
c8 list pd --allVersions --dry-run
```

```expect json
{"command": "list process-definitions", "body": {"filter": {"tenantId": "<default>"}}}
```

```expect not-contains
isLatestVersion
```

### list pd --version looks in every version

```sh
c8 list pd --id order-process --version 1 --dry-run
```

```expect json
{"body": {"filter": {"processDefinitionId": "order-process", "version": 1}}}
```

```expect not-contains
isLatestVersion
```

### list pd sends its filter flags

`--iid` and `--iname` filter the results case-insensitively, so they are not
in the request.

```sh
c8 list pd --bpmnProcessId order-process --name Order --key 2251799813685249 --iid ORDER-PROCESS --iname order --dry-run
```

```expect json
{"command": "list process-definitions", "body": {"filter": {"tenantId": "<default>", "processDefinitionId": "order-process", "name": "Order", "processDefinitionKey": "2251799813685249"}}}
```

### list pd sends --id as the process definition ID

```sh
c8 list pd --id order-process --dry-run
```

```expect json
{"command": "list process-definitions", "body": {"filter": {"tenantId": "<default>", "processDefinitionId": "order-process"}}}
```

### list pd sends --processDefinitionId as the process definition ID

```sh
c8 list pd --processDefinitionId order-process --dry-run
```

```expect json
{"command": "list process-definitions", "body": {"filter": {"tenantId": "<default>", "processDefinitionId": "order-process"}}}
```

### list pd rejects --dateField

```sh
c8 list pd --dateField creationTime --dry-run
```

exit: 1

```expect contains stderr
--dateField cannot be used with process definitions
```

### list pd rejects --between

```sh
c8 list pd --between 2024-01-01..2024-12-31 --dry-run
```

exit: 1

```expect contains stderr
--between cannot be used with process definitions
```

## Get

### get pd reads one definition by key

```sh
c8 get pd 2251799813685249 --dry-run
```

```expect json
{"command": "get process-definition", "method": "GET", "url": "http://test-cluster/v2/process-definitions/2251799813685249"}
```

### get pd --xml reads its BPMN XML

```sh
c8 get pd 2251799813685249 --xml --dry-run
```

```expect json
{"command": "get process-definition xml", "method": "GET", "url": "http://test-cluster/v2/process-definitions/2251799813685249/xml"}
```

### get pd without a key fails

```sh
c8 get pd
```

exit: 1

```expect contains stderr
Process definition key required. Usage: c8 get process-definition <key>
```

## Suspend and resume

### suspend pd by key, with its running instances

```sh
c8 suspend pd 2251799813685249 --includeProcessInstances --dry-run
```

```expect json
{"command": "suspend process-definition", "method": "POST", "url": "http://test-cluster/v2/process-definitions/suspension", "body": {"processDefinitionKey": "2251799813685249", "includeProcessInstances": true}}
```

### suspend pd by process ID, version and tenant

```sh
c8 suspend pd --processDefinitionId order-process --version 2 --tenantId tenant-a --dry-run
```

```expect json
{"command": "suspend process-definition", "body": {"processDefinitionId": "order-process", "processDefinitionVersion": 2, "tenantId": "tenant-a"}}
```

### resume pd by process ID, with its running instances

```sh
c8 resume pd --processDefinitionId order-process --tenantId tenant-a --includeProcessInstances --dry-run
```

```expect json
{"command": "resume process-definition", "method": "POST", "url": "http://test-cluster/v2/process-definitions/resumption", "body": {"processDefinitionId": "order-process", "tenantId": "tenant-a", "includeProcessInstances": true}}
```

### resume pd by key

```sh
c8 resume pd 2251799813685249 --dry-run
```

```expect json
{"command": "resume process-definition", "body": {"processDefinitionKey": "2251799813685249"}}
```

### suspend pd needs a key or a process ID

```sh
c8 suspend pd --dry-run
```

exit: 1

```expect contains stderr
✗ Failed to suspend process definition
```

```expect contains stderr
Process definition key or --processDefinitionId required.
```

### suspend pd rejects a key together with a process ID

```sh
c8 suspend pd 2251799813685249 --processDefinitionId order-process --dry-run
```

exit: 1

```expect contains stderr
Pass either a process definition key or --processDefinitionId, not both
```

### resume pd rejects --tenantId with a key

```sh
c8 resume pd 2251799813685249 --tenantId tenant-a --dry-run
```

exit: 1

```expect contains stderr
--version and --tenantId only apply with --processDefinitionId, not with a process definition key
```

## Delete

### delete pd by key

```sh
c8 delete pd 2251799813685249 --deleteHistory --dry-run
```

```expect json
{"command": "delete process-definition", "method": "POST", "url": "http://test-cluster/v2/resources/2251799813685249/deletion", "body": {"deleteHistory": true}}
```

### delete pd by process ID searches the versions first

```sh
c8 delete pd --processDefinitionId order-process --tenantId tenant-a --dry-run
```

```expect json
{"command": "delete process-definition", "requests": [{"method": "POST", "url": "http://test-cluster/v2/process-definitions/search", "body": {"filter": {"processDefinitionId": "order-process", "tenantId": "tenant-a"}}}]}
```

### delete pd needs a key or a process ID

```sh
c8 delete pd --dry-run
```

exit: 1

```expect contains stderr
Process definition key or --processDefinitionId required.
```
