# Process instance requests and argument checks

What `create`, `await`, `list`, `search`, `get`, `cancel`, `suspend`,
`resume`, `migrate` and `modify` send for process instances, and how they
reject missing or invalid arguments before any request. Every step uses
`--dry-run` or fails before any request, so no cluster is needed. Features
that need a newer cluster than the integration matrix's oldest (Business ID
on 8.9+, suspend and resume on 8.10+, a single-instance `--move` on 8.9+) are
covered here and in the manual steps of `instances.md`.

`list pi` accepts some filter flags it doesn't send
(https://github.com/camunda/c8ctl/issues/1243); that step is manual until it
is fixed.

## Create and await

### create pi sends variables, Business ID, start elements and the await options

`--startElementId` is repeatable: the instance starts at each element
instead of the start event.

```sh
c8 create pi --id order-process --businessId order-123 --variables '{"amount":42}' --startElementId Task_A --startElementId Task_B --awaitCompletion --fetchVariables --requestTimeout 30000 --dry-run
```

```expect json
{"dryRun": true, "command": "create process-instance", "method": "POST", "url": "http://test-cluster/v2/process-instances", "body": {"processDefinitionId": "order-process", "businessId": "order-123", "variables": {"amount": 42}, "startInstructions": [{"elementId": "Task_A"}, {"elementId": "Task_B"}], "awaitCompletion": true, "requestTimeout": 30000}}
```

### create pi --bpmnProcessId and --processDefinitionId name the process too

```sh
c8 create pi --bpmnProcessId order-process --dry-run
```

```expect json
{"command": "create process-instance", "body": {"processDefinitionId": "order-process"}}
```

### create pi --processDefinitionId

```sh
c8 create pi --processDefinitionId order-process --dry-run
```

```expect json
{"body": {"processDefinitionId": "order-process"}}
```

### create pi without a process ID fails

```sh
c8 create pi
```

exit: 1

```expect contains stderr
✗ Failed to create process instance
```

```expect contains stderr
processDefinitionId is required. Use --processDefinitionId or --bpmnProcessId or --id flag
```

### create pi rejects variables that are not JSON

```sh
c8 create pi --id order-process --variables not-json
```

exit: 1

```expect contains stderr
Invalid JSON for variables
```

### create pi --fetchVariables needs --awaitCompletion

```sh
c8 create pi --id order-process --fetchVariables
```

exit: 1

```expect contains stderr
--fetchVariables can only be used with --awaitCompletion
```

### await pi always awaits completion

```sh
c8 await pi --processDefinitionId order-process --businessId claim-456 --variables '{"amount":42}' --startElementId Task_A --fetchVariables --requestTimeout 30000 --dry-run
```

```expect json
{"command": "await process-instance", "method": "POST", "url": "http://test-cluster/v2/process-instances", "body": {"processDefinitionId": "order-process", "businessId": "claim-456", "variables": {"amount": 42}, "startInstructions": [{"elementId": "Task_A"}], "awaitCompletion": true, "requestTimeout": 30000}}
```

### await pi --id and --bpmnProcessId name the process

```sh
c8 await pi --id order-process --dry-run
```

```expect json
{"command": "await process-instance", "body": {"processDefinitionId": "order-process", "awaitCompletion": true}}
```

### await pi --bpmnProcessId

```sh
c8 await pi --bpmnProcessId order-process --dry-run
```

```expect json
{"body": {"processDefinitionId": "order-process"}}
```

### await pi without a process ID fails

```sh
c8 await pi
```

exit: 1

```expect contains stderr
processDefinitionId is required.
```

## List and search

### list pi shows active instances by default

```sh
c8 list pi --dry-run
```

```expect json
{"command": "list process-instances", "method": "POST", "url": "http://test-cluster/v2/process-instances/search", "body": {"filter": {"state": "ACTIVE"}}}
```

### list pi sends the process, Business ID, state and date filters

`--between` filters on `--dateField` (default `startDate`).

```sh
c8 list pi --bpmnProcessId order-process --businessId order-123 --state COMPLETED --between 2024-01-01..2024-12-31 --dateField endDate --dry-run
```

```expect json
{"body": {"filter": {"processDefinitionId": "order-process", "businessId": "order-123", "state": "COMPLETED", "endDate": {"$gte": "2024-01-01T00:00:00.000Z", "$lte": "2024-12-31T23:59:59.999Z"}}}}
```

### list pi --between is open-ended on either side

```sh
c8 list pi --id order-process --all --between ..2024-12-31 --dry-run
```

```expect json
{"body": {"filter": {"processDefinitionId": "order-process", "startDate": {"$lte": "2024-12-31T23:59:59.999Z"}}}}
```

```expect not-contains
ACTIVE
```

### list pi --processDefinitionId, sorting and limit

```sh
c8 list pi --processDefinitionId order-process --sortBy Key --desc --limit 5 --dry-run
```

```expect json
{"body": {"filter": {"processDefinitionId": "order-process"}}}
```

### list pi --asc is accepted

```sh
c8 list pi --sortBy Key --asc --dry-run
```

```expect json
{"command": "list process-instances"}
```

### list pi rejects an invalid --between

```sh
c8 list pi --between yesterday --dry-run
```

exit: 1

```expect contains stderr
Invalid --between value. Expected format: <from>..<to>
```

### list pi rejects an invalid --limit

```sh
c8 list pi --limit abc --dry-run
```

exit: 1

```expect contains stderr
--limit must be a positive integer.
```

### manual: list pi applies the key filters

Known failing: https://github.com/camunda/c8ctl/issues/1243. `list pi`
accepts these flags but does not send them.

```sh
c8 list pi --key 2251799813685249 --processDefinitionKey 2251799813685250 --parentProcessInstanceKey 2251799813685251 --iid ORDER-PROCESS --dry-run
```

Expected after the fix: the filter has `processInstanceKey`,
`processDefinitionKey` and `parentProcessInstanceKey`, and the results are
filtered by `--iid` (as `search pi` does).

### search pi sends every filter

```sh
c8 search pi --bpmnProcessId order-process --businessId order-123 --processDefinitionKey 2251799813685250 --state ACTIVE --key 2251799813685249 --parentProcessInstanceKey 2251799813685251 --between 2024-01-01.. --dateField startDate --dry-run
```

```expect json
{"command": "search process-instances", "method": "POST", "url": "http://test-cluster/v2/process-instances/search", "body": {"filter": {"processDefinitionId": "order-process", "businessId": "order-123", "processDefinitionKey": "2251799813685250", "state": "ACTIVE", "processInstanceKey": "2251799813685249", "parentProcessInstanceKey": "2251799813685251", "startDate": {"$gte": "2024-01-01T00:00:00.000Z"}}}}
```

### search pi --id, --processDefinitionId and the result options

`--iid` filters the results case-insensitively, so it is not in the request.

```sh
c8 search pi --id order-process --iid ORDER-PROCESS --sortBy Key --asc --limit 10 --dry-run
```

```expect json
{"body": {"filter": {"processDefinitionId": "order-process"}}}
```

### search pi --processDefinitionId with --desc

```sh
c8 search pi --processDefinitionId order-process --sortBy Key --desc --dry-run
```

```expect json
{"body": {"filter": {"processDefinitionId": "order-process"}}}
```

### search pi rejects an invalid --between

```sh
c8 search pi --between 2024-13-45..soon --dry-run
```

exit: 1

```expect contains stderr
Invalid --between value.
```

## Get, cancel, suspend and resume

### get pi reads one instance

```sh
c8 get pi 2251799813685249 --variables --dry-run
```

```expect json
{"command": "get process-instance", "method": "GET", "url": "http://test-cluster/v2/process-instances/2251799813685249"}
```

### cancel pi

```sh
c8 cancel pi 2251799813685249 --dry-run
```

```expect json
{"command": "cancel process-instance", "method": "POST", "url": "http://test-cluster/v2/process-instances/2251799813685249/cancellation"}
```

### cancel pi without a key fails

```sh
c8 cancel pi
```

exit: 1

```expect contains stderr
Process instance key required. Usage: c8 cancel process-instance <key>
```

### suspend pi

```sh
c8 suspend pi 2251799813685249 --dry-run
```

```expect json
{"command": "suspend process-instance", "method": "POST", "url": "http://test-cluster/v2/process-instances/2251799813685249/suspension"}
```

### resume pi

```sh
c8 resume pi 2251799813685249 --dry-run
```

```expect json
{"command": "resume process-instance", "method": "POST", "url": "http://test-cluster/v2/process-instances/2251799813685249/resumption"}
```

### suspend pi without a key fails

```sh
c8 suspend pi
```

exit: 1

```expect contains stderr
Process instance key required. Usage: c8 suspend process-instance <key>
```

### resume pi without a key fails

```sh
c8 resume pi
```

exit: 1

```expect contains stderr
Process instance key required. Usage: c8 resume process-instance <key>
```

## Migrate

### migrate pi maps each element to the target definition

```sh
c8 migrate pi 2251799813685249 --targetProcessDefinitionKey 2251799813686001 --map Task_A=Task_A2 --map Task_B=Task_B2 --dry-run
```

```expect json
{"command": "migrate process-instance", "method": "POST", "url": "http://test-cluster/v2/process-instances/2251799813685249/migration", "body": {"targetProcessDefinitionKey": "2251799813686001", "mappingInstructions": [{"sourceElementId": "Task_A", "targetElementId": "Task_A2"}, {"sourceElementId": "Task_B", "targetElementId": "Task_B2"}]}}
```

### migrate pi --processDefinitionKey migrates every active instance in a batch

```sh
c8 migrate pi --processDefinitionKey 2251799813685250 --targetProcessDefinitionKey 2251799813686001 --map Task_A=Task_A2 --dry-run
```

```expect json
{"command": "migrate process-instances", "url": "http://test-cluster/v2/process-instances/migration", "body": {"filter": {"processDefinitionKey": "2251799813685250"}, "migrationPlan": {"targetProcessDefinitionKey": "2251799813686001", "mappingInstructions": [{"sourceElementId": "Task_A", "targetElementId": "Task_A2"}]}}}
```

### migrate pi needs --targetProcessDefinitionKey

```sh
c8 migrate pi 2251799813685249 --map Task_A=Task_A2 --dry-run
```

exit: 1

```expect contains stderr
--targetProcessDefinitionKey is required
```

### migrate pi needs at least one --map

```sh
c8 migrate pi 2251799813685249 --targetProcessDefinitionKey 2251799813686001 --dry-run
```

exit: 1

```expect contains stderr
At least one --map <sourceElementId>=<targetElementId> is required
```

### migrate pi rejects a --map without =

```sh
c8 migrate pi 2251799813685249 --targetProcessDefinitionKey 2251799813686001 --map Task_A --dry-run
```

exit: 1

```expect contains stderr
Invalid --map: expected <sourceElementId>=<targetElementId>, got "Task_A"
```

### migrate pi needs an instance key or --processDefinitionKey

```sh
c8 migrate pi --targetProcessDefinitionKey 2251799813686001 --map Task_A=Task_A2 --dry-run
```

exit: 1

```expect contains stderr
Process instance key or --processDefinitionKey required.
```

### migrate pi rejects an instance key together with --processDefinitionKey

```sh
c8 migrate pi 2251799813685249 --processDefinitionKey 2251799813685250 --targetProcessDefinitionKey 2251799813686001 --map Task_A=Task_A2 --dry-run
```

exit: 1

```expect contains stderr
Pass either a process instance key (single migration) or --processDefinitionKey (batch migration), not both
```

## Modify

### modify pi activates, terminates and moves in one request

`--terminate` takes an element instance key, or (Camunda 8.9+) an element ID
for all its active instances.

```sh
c8 modify pi 2251799813685249 --activate Task_B --terminate 2251799813685260 --terminate Task_C --move Task_A=Task_D --operationReference 7 --dry-run
```

```expect json
{"command": "modify process-instance", "method": "POST", "url": "http://test-cluster/v2/process-instances/2251799813685249/modification", "body": {"activateInstructions": [{"elementId": "Task_B"}], "terminateInstructions": [{"elementInstanceKey": "2251799813685260"}, {"elementId": "Task_C"}], "moveInstructions": [{"sourceElementInstruction": {"sourceType": "byId", "sourceElementId": "Task_A"}, "targetElementId": "Task_D"}], "operationReference": 7}}
```

### modify pi --instructions sends the instructions as given

```sh
c8 modify pi 2251799813685249 --instructions '{"activateInstructions":[{"elementId":"Task_B","variableInstructions":[{"variables":{"x":1}}]}]}' --dry-run
```

```expect json
{"command": "modify process-instance", "body": {"activateInstructions": [{"elementId": "Task_B", "variableInstructions": [{"variables": {"x": 1}}]}]}}
```

### modify pi --processDefinitionKey moves tokens in a batch

```sh
c8 modify pi --processDefinitionKey 2251799813685250 --move Task_A=Task_B --dry-run
```

```expect json
{"command": "modify process-instances", "url": "http://test-cluster/v2/process-instances/modification", "body": {"filter": {"processDefinitionKey": "2251799813685250"}, "moveInstructions": [{"sourceElementId": "Task_A", "targetElementId": "Task_B"}]}}
```

### modify pi needs an instruction

```sh
c8 modify pi 2251799813685249 --dry-run
```

exit: 1

```expect contains stderr
At least one modification instruction is required
```

### modify pi rejects an invalid --operationReference

```sh
c8 modify pi 2251799813685249 --activate Task_B --operationReference -3 --dry-run
```

exit: 1

```expect contains stderr
Invalid --operationReference: must be a positive integer, got "-3"
```

### modify pi batch mode only moves

```sh
c8 modify pi --processDefinitionKey 2251799813685250 --activate Task_B --dry-run
```

exit: 1

```expect contains stderr
Batch modification only supports --move <sourceElementId>=<targetElementId>
```

### modify pi needs an instance key or --processDefinitionKey

```sh
c8 modify pi --move Task_A=Task_B --dry-run
```

exit: 1

```expect contains stderr
Process instance key or --processDefinitionKey required.
```

### manual: a non-numeric key is rejected without a stack trace

Known failing: https://github.com/camunda/c8ctl/issues/1244.

```sh
c8 cancel pi abc
```

Expected after the fix: exit code 1 and a `✗` message saying the process
instance key must be a number, without "Unexpected error" or a stack trace.
