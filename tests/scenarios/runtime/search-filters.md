# Search and list filters for jobs, user tasks, incidents, variables and message subscriptions

`c8 search <resource>` and `c8 list <resource>` turn their flags into the
filter of a search request. This scenario checks, with `--dry-run`, which
request each flag produces, so it needs no cluster. The cluster scenarios in
this directory (`jobs.md`, `user-tasks.md`, `messages.md`, `variables.md`)
run the same searches against real data.

Flags that only change the output (`--sortBy`, `--asc`, `--desc`, `--limit`)
and the case-insensitive flags (`--iid`, `--itype`, `--iassignee`, `--iname`,
`--ivalue`, `--ierrorMessage`, which c8ctl applies to the results) do not
appear in the request body.

## Jobs

### list jobs sends every server-side filter

```sh
c8 list jobs --state CREATED --type scenario-runtime-job --processInstanceKey 2251799813685250 --processDefinitionKey 2251799813685249 --limit 5 --sortBy Type --asc --dry-run
```

```expect json
{"dryRun": true, "command": "list jobs", "method": "POST", "url": "http://test-cluster/v2/jobs/search", "body": {"filter": {"tenantId": "<default>", "state": "CREATED", "type": "scenario-runtime-job", "processInstanceKey": "2251799813685250", "processDefinitionKey": "2251799813685249"}}}
```

### list jobs with a date range filters on the creation time

```sh
c8 list jobs --itype "SCENARIO-*" --between 2026-01-01..2026-02-01 --dateField creationTime --desc --dry-run
```

```expect json
{"body": {"filter": {"creationTime": {"$gte": "2026-01-01T00:00:00.000Z", "$lte": "2026-02-01T23:59:59.999Z"}}}}
```

### list jobs sends its state and type filters

```sh
c8 list jobs --state FAILED --type scenario-runtime-job --limit 5 --sortBy Retries --desc --dry-run
```

```expect json
{"command": "list jobs", "url": "http://test-cluster/v2/jobs/search", "body": {"filter": {"tenantId": "<default>", "state": "FAILED", "type": "scenario-runtime-job"}}}
```

### list jobs --state=any keeps every state

Without `--state`, `list jobs` lists only created and failed jobs.

```sh
c8 list jobs --state=any --dry-run
```

```expect json
{"command": "list jobs", "body": {"filter": {"tenantId": "<default>"}}}
```

```expect not-contains
"state"
```

### list jobs with --all and a date range

```sh
c8 list jobs --all --between 2026-01-01..2026-02-01 --dateField creationTime --asc --dry-run
```

```expect json
{"body": {"filter": {"creationTime": {"$gte": "2026-01-01T00:00:00.000Z", "$lte": "2026-02-01T23:59:59.999Z"}}}}
```

### list jobs filters by process instance, definition and case-insensitive type

`--itype` narrows the listed jobs after the request, as it always did for `search jobs`, so
it is not in the body.

```sh
c8 list jobs --processInstanceKey 2251799813685250 --processDefinitionKey 2251799813685249 --itype "SCENARIO-*" --dry-run
```

```expect json
{"command": "list jobs", "body": {"filter": {"tenantId": "<default>", "state": {"$in": ["CREATED", "FAILED", "RETRIES_UPDATED", "TIMED_OUT"]}, "processInstanceKey": "2251799813685250", "processDefinitionKey": "2251799813685249"}}}
```

## User tasks

### list user-task sends every server-side filter

```sh
c8 list ut --state CREATED --assignee demo --processInstanceKey 2251799813685250 --processDefinitionKey 2251799813685249 --elementId review --limit 5 --sortBy Name --asc --dry-run
```

```expect json
{"command": "list user-tasks", "url": "http://test-cluster/v2/user-tasks/search", "body": {"filter": {"tenantId": "<default>", "state": "CREATED", "assignee": "demo", "processInstanceKey": "2251799813685250", "processDefinitionKey": "2251799813685249", "elementId": "review"}}}
```

### list user-task with a date range on the creation date

```sh
c8 list user-task --state any --iassignee "DEM*" --between 2026-01-01..2026-02-01 --dateField creationDate --desc --dry-run
```

```expect json
{"body": {"filter": {"creationDate": {"$gte": "2026-01-01T00:00:00.000Z", "$lte": "2026-02-01T23:59:59.999Z"}}}}
```

### list user-task lists open tasks by default

```sh
c8 list ut --assignee demo --limit 5 --sortBy Name --asc --dry-run
```

```expect json
{"command": "list user-tasks", "url": "http://test-cluster/v2/user-tasks/search", "body": {"filter": {"tenantId": "<default>", "state": "CREATED", "assignee": "demo"}}}
```

### list user-task with --all keeps the default state filter

`--all` only fetches every page; `--state any` removes the default state filter.

```sh
c8 list user-task --all --between 2026-01-01..2026-02-01 --dateField creationDate --desc --dry-run
```

```expect json
{"body": {"filter": {"tenantId": "<default>", "state": "CREATED", "creationDate": {"$gte": "2026-01-01T00:00:00.000Z", "$lte": "2026-02-01T23:59:59.999Z"}}}}
```

### list process-instance with --all keeps the default state filter

```sh
c8 list pi --all --processDefinitionKey 2251799813685249 --dry-run
```

```expect json
{"command": "list process-instances", "body": {"filter": {"tenantId": "<default>", "state": "ACTIVE", "processDefinitionKey": "2251799813685249"}}}
```

### list user-task with --all and --state any fetches every page of every state

```sh
c8 list ut --all --state any --assignee demo --dry-run
```

```expect json
{"command": "list user-tasks", "body": {"filter": {"tenantId": "<default>", "assignee": "demo"}}}
```

```expect not-contains
"state"
```

### list user-task with --state ANY drops the state filter and keeps the others

```sh
c8 list ut --state ANY --assignee demo --dry-run
```

```expect json
{"command": "list user-tasks", "body": {"filter": {"tenantId": "<default>", "assignee": "demo"}}}
```

```expect not-contains
"state"
```

### list process-instance with --state any drops the state filter and keeps the others

```sh
c8 list pi --state any --processDefinitionKey 2251799813685249 --dry-run
```

```expect json
{"command": "list process-instances", "body": {"filter": {"tenantId": "<default>", "processDefinitionKey": "2251799813685249"}}}
```

```expect not-contains
"state"
```

### list user-task with an explicit state

```sh
c8 list ut --state COMPLETED --dry-run
```

```expect json
{"body": {"filter": {"state": "COMPLETED"}}}
```

### list user-task filters by process instance, definition, element and case-insensitive assignee

`--iassignee` narrows the listed tasks after the request, as it always did for `search user-task`
does, so it is not in the body.

```sh
c8 list ut --processInstanceKey 2251799813685250 --processDefinitionKey 2251799813685249 --elementId review --iassignee "DEM*" --dry-run
```

```expect json
{"command": "list user-tasks", "body": {"filter": {"tenantId": "<default>", "state": "CREATED", "processInstanceKey": "2251799813685250", "processDefinitionKey": "2251799813685249", "elementId": "review"}}}
```

## Incidents

### list incident sends every server-side filter

`--bpmnProcessId`, `--processDefinitionId` and `--id` all filter by the process
definition id. When several are given, the order on the command line does not
matter: `--id` wins over `--processDefinitionId`, which wins over
`--bpmnProcessId`.

```sh
c8 list incident --state ACTIVE --errorType JOB_NO_RETRIES --errorMessage boom --processInstanceKey 2251799813685250 --processDefinitionKey 2251799813685249 --bpmnProcessId scenario-runtime-job --limit 5 --sortBy Type --asc --dry-run
```

```expect json
{"command": "list incidents", "url": "http://test-cluster/v2/incidents/search", "body": {"filter": {"tenantId": "<default>", "state": "ACTIVE", "errorType": "JOB_NO_RETRIES", "errorMessage": "boom", "processInstanceKey": "2251799813685250", "processDefinitionKey": "2251799813685249", "processDefinitionId": "scenario-runtime-job"}}}
```

### list incident by process definition id

```sh
c8 list inc --processDefinitionId scenario-runtime-job --dry-run
```

```expect json
{"body": {"filter": {"processDefinitionId": "scenario-runtime-job"}}}
```

### list incident by the --id alias

```sh
c8 list inc --id scenario-runtime-job --dry-run
```

```expect json
{"body": {"filter": {"processDefinitionId": "scenario-runtime-job"}}}
```

### list incident alias precedence: --id wins over the other aliases

```sh
c8 list inc --bpmnProcessId from-bpmn --processDefinitionId from-pdid --id from-id --dry-run
```

```expect json
{"body": {"filter": {"processDefinitionId": "from-id"}}}
```

### list incident alias precedence: --processDefinitionId wins over --bpmnProcessId

```sh
c8 list inc --processDefinitionId from-pdid --bpmnProcessId from-bpmn --dry-run
```

```expect json
{"body": {"filter": {"processDefinitionId": "from-pdid"}}}
```

### list incident with case-insensitive filters and a date range

```sh
c8 list incident --iid "SCENARIO-*" --ierrorMessage "*BOOM*" --between 2026-01-01..2026-02-01 --dateField creationTime --desc --dry-run
```

```expect json
{"body": {"filter": {"creationTime": {"$gte": "2026-01-01T00:00:00.000Z", "$lte": "2026-02-01T23:59:59.999Z"}}}}
```

### list incident --includeCalled searches the instance and the instances it called

```sh
c8 list incident --processInstanceKey 2251799813685250 --includeCalled --dry-run
```

```expect json
{"method": "POST", "url": "http://test-cluster/v2/process-instances/2251799813685250/incidents/search"}
```

### list incident sends its state and process instance filters

```sh
c8 list inc --state ACTIVE --processInstanceKey 2251799813685250 --limit 5 --sortBy Type --asc --dry-run
```

```expect json
{"command": "list incidents", "url": "http://test-cluster/v2/incidents/search", "body": {"filter": {"tenantId": "<default>", "state": "ACTIVE", "processInstanceKey": "2251799813685250"}}}
```

### list incident --state=any keeps every state

Without `--state`, `list incident` lists only active incidents.

```sh
c8 list incident --state=any --dry-run
```

```expect json
{"command": "list incidents", "body": {"filter": {"tenantId": "<default>"}}}
```

```expect not-contains
"state"
```

### list incident with --all and a date range

```sh
c8 list incident --all --between 2026-01-01..2026-02-01 --dateField creationTime --desc --dry-run
```

```expect json
{"body": {"filter": {"creationTime": {"$gte": "2026-01-01T00:00:00.000Z", "$lte": "2026-02-01T23:59:59.999Z"}}}}
```

### list incident filters by error and process definition

`--processDefinitionId`, `--bpmnProcessId` and `--id` all set
`processDefinitionId`. `--iid` and `--ierrorMessage` narrow the listed
incidents after the request, as it always did for `search incident`, so they are not in the
body.

```sh
c8 list inc --errorType JOB_NO_RETRIES --errorMessage boom --processDefinitionKey 2251799813685249 --processDefinitionId scenario-runtime-job --bpmnProcessId scenario-runtime-job --id scenario-runtime-job --iid "SCENARIO-*" --ierrorMessage "*BOOM*" --dry-run
```

```expect json
{"command": "list incidents", "body": {"filter": {"tenantId": "<default>", "state": "ACTIVE", "errorType": "JOB_NO_RETRIES", "errorMessage": "boom", "processDefinitionKey": "2251799813685249", "processDefinitionId": "scenario-runtime-job"}}}
```

## Variables

### search variable sends every server-side filter

`--value` is the variable's JSON value, so a string value keeps its quotes.
`--fullValue` asks for untruncated values (`truncateValues=false`).

```sh
c8 search variable --name orderId --value '"A-1"' --processInstanceKey 2251799813685250 --scopeKey 2251799813685251 --fullValue --limit 5 --sortBy Name --asc --dry-run
```

```expect json
{"command": "search variables", "url": "http://test-cluster/v2/variables/search", "body": {"filter": {"tenantId": "<default>", "name": "orderId", "value": "\"A-1\"", "processInstanceKey": "2251799813685250", "scopeKey": "2251799813685251"}}}
```

### search variable with case-insensitive filters

```sh
c8 search variables --iname "ORDER*" --ivalue "*a-1*" --desc --dry-run
```

```expect json
{"command": "search variables", "body": {"filter": {"tenantId": "<default>"}}}
```

### search variable rejects a date range

Variables have no date field to filter on, so `--between` is rejected rather
than ignored.

```sh
c8 search variable --between 2026-01-01..2026-02-01 --dateField creationTime --dry-run
```

exit: 1

```expect contains stderr
--between is not supported for variables
```

### list incident rejects a bare --between

A `--between` with no value must fail rather than run unfiltered.

```sh
c8 list incident --between --dry-run
```

exit: 1

```expect contains stderr
Invalid --between: needs a value
```

### list jobs rejects a bare --dateField at the end

```sh
c8 list jobs --dry-run --dateField
```

exit: 1

```expect contains stderr
Invalid --dateField: needs a value
```

## Message subscriptions

### search message-subscription sends every server-side filter

```sh
c8 search message-subscription --messageName scenario-runtime-payment --correlationKey order-1 --processInstanceKey 2251799813685250 --state CREATED --limit 5 --sortBy messageName --asc --dry-run
```

```expect json
{"command": "search message-subscription", "url": "http://test-cluster/v2/message-subscriptions/search", "body": {"filter": {"tenantId": "<default>", "messageName": "scenario-runtime-payment", "correlationKey": "order-1", "processInstanceKey": "2251799813685250", "messageSubscriptionState": "CREATED"}}}
```

### search message-subscription filters by a date range

The date range filters on `lastUpdatedDate` unless `--dateField` names
another field.

```sh
c8 search message-subscription --between 2026-01-01..2026-02-01 --dateField lastUpdatedDate --desc --dry-run
```

```expect json
{"command": "search message-subscription", "body": {"filter": {"tenantId": "<default>", "lastUpdatedDate": {"$gte": "2026-01-01T00:00:00.000Z", "$lte": "2026-02-01T23:59:59.999Z"}}}}
```
