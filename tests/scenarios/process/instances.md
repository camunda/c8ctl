---
cluster: true
fixtures: simple.bpmn, simple-user-task.bpmn, migration, modification
---

# Create, find, cancel, migrate and modify process instances

The life of process instances on a cluster: start them (and wait for
them), find them with `list` and `search`, read one with `get`, cancel one,
migrate one to a new definition version and modify one. Instance and
definition keys change on every run, so steps capture them. Searches are
eventually consistent, so the steps that read the search index retry.

Prerequisites: a disposable cluster. Fixtures: `simple.bpmn`
(`simple-process`, completes at once), `simple-user-task.bpmn`
(`simple-user-task`, waits at a user task), `migration/` (`migration-process`
v1 waits at `Task_Review`, v2 at `Task_ReviewV2`) and `modification/`
(`modification-process`, waits at `Task_A`).

The integration matrix starts at Camunda 8.8, so features of newer versions
(Business ID, suspend and resume of instances, a single-instance `--move`) are
manual steps here; their requests are checked in `instances-dry-run.md`.

The integration matrix runs this file on Camunda 8.8, 8.9 and 8.10
(https://github.com/camunda/c8ctl/issues/1290).

## Start instances

### Deploy the processes

```sh
c8 deploy simple.bpmn simple-user-task.bpmn
```

```expect contains
Deployment successful
```

### Deploy the user task process again to capture its definition key

The content is unchanged, so this returns the existing definition.

```sh
c8 deploy simple-user-task.bpmn --json
```

capture: utKey = json:0.Key

```expect json
[{"ID": "simple-user-task"}]
```

### create pi starts an instance and prints its key

```sh
c8 create pi --id simple-user-task
```

capture: piKey = regex:Process instance created \[Key: (\d+)\]

```expect contains
✓ Process instance created [Key: {{*}}]
```

### create pi with variables

```sh
c8 create pi --bpmnProcessId simple-user-task --variables '{"orderId":"order-1"}'
```

capture: varsKey = regex:Process instance created \[Key: (\d+)\]

```expect contains
✓ Process instance created [Key: {{*}}]
```

### create pi --startElementId starts at the given element

```sh
c8 create pi --processDefinitionId simple-process --startElementId Activity_17s7axj
```

```expect contains
✓ Process instance created [Key: {{*}}]
```

### create pi --json prints the new key on stdout

```sh
c8 create pi --id simple-process --json
```

```expect json
{"status": "success", "message": "Process instance created", "key": "{{*}}"}
```

```expect not-contains stderr
"status":"success"
```

### create pi --json --fields key prints only the new key

```sh
c8 create pi --id simple-process --json --fields KEY
```

```expect json
{"key": "{{*}}"}
```

```expect not-contains
"status"
```

```expect not-contains
"message"
```

### create pi --json keeps the key when --fields matches nothing

```sh
c8 create pi --id simple-process --json --fields processInstanceKey
```

```expect json
{"status": "success", "message": "Process instance created", "key": "{{*}}"}
```

### create pi --awaitCompletion waits and prints the result

```sh
c8 create pi --id simple-process --variables '{"greeting":"hi"}' --awaitCompletion --fetchVariables --requestTimeout 30000
```

```expect contains
Waiting for process instance to complete...
```

```expect contains
✓ Process instance completed [Key: {{*}}]
```

```expect contains
"greeting": "hi"
```

### await pi waits for completion, with JSON output

```sh
c8 await pi --processDefinitionId simple-process --variables '{"greeting":"hi"}' --requestTimeout 30000 --json
```

```expect json
{"processDefinitionId": "simple-process", "variables": {"greeting": "hi"}}
```

### await pi --id, --startElementId and --fetchVariables

```sh
c8 await pi --id simple-process --startElementId Activity_17s7axj --fetchVariables
```

```expect contains
Note: --fetchVariables is not yet supported by the API. All variables will be returned.
```

```expect contains
✓ Process instance completed [Key: {{*}}]
```

### await pi --bpmnProcessId

```sh
c8 await pi --bpmnProcessId simple-process
```

```expect contains
✓ Process instance completed [Key: {{*}}]
```

### create pi fails for a process that is not deployed

```sh
c8 create pi --id c8ctl-scenario-no-such-process
```

exit: 1

```expect contains stderr
✗ Failed to create process instance
```

## Find and read instances

### list pi shows the active instance

```sh
c8 list pi --id simple-user-task
```

retry: 60s

```expect contains
{{piKey}}
```

### list pi --json filters by process and state

```sh
c8 list pi --processDefinitionId simple-user-task --state ACTIVE --sortBy Key --desc --limit 1000 --json
```

retry: 60s

```expect json
[{"Key": "{{piKey}}", "Process ID": "simple-user-task", "State": "ACTIVE"}]
```

### list pi --between with an open-ended range finds it

```sh
c8 list pi --bpmnProcessId simple-user-task --between 2000-01-01.. --sortBy Key --asc
```

retry: 60s

```expect contains
{{piKey}}
```

### list pi --between in the far past finds nothing

```sh
c8 list pi --id simple-user-task --between 2000-01-01..2000-01-02
```

```expect contains
No ACTIVE process instances found for process "simple-user-task", startDate within the given range
```

### list pi --state any --dateField endDate finds completed instances

```sh
c8 list pi --id simple-process --state any --between 2000-01-01.. --dateField endDate
```

retry: 60s

```expect contains
COMPLETED
```

### list pi by process ID and state

```sh
c8 list pi --id simple-user-task --state ACTIVE
```

retry: 60s

```expect contains
{{piKey}}
```

### list pi by key returns it as JSON

```sh
c8 list pi --state any --key {{piKey}} --json
```

retry: 60s

```expect json
[{"Key": "{{piKey}}", "Process ID": "simple-user-task", "State": "ACTIVE"}]
```

### list pi by definition key, case-insensitive ID, sorted and limited

```sh
c8 list pi --state any --processDefinitionKey {{utKey}} --iid SIMPLE-USER-TASK --bpmnProcessId simple-user-task --sortBy Key --desc --limit 1000
```

retry: 60s

```expect contains
{{piKey}}
```

### list pi --processDefinitionId with --between and --asc

```sh
c8 list pi --state any --processDefinitionId simple-user-task --between 2000-01-01.. --dateField startDate --sortBy Key --asc
```

retry: 60s

```expect contains
{{piKey}}
```

### list pi finds no child instances of a process without call activities

```sh
c8 list pi --state any --parentProcessInstanceKey {{piKey}}
```

```expect contains
No process instances found
```

### get pi --variables includes the variables

```sh
c8 get pi {{varsKey}} --variables --json
```

retry: 60s

```expect json
{"processInstanceKey": "{{varsKey}}", "processDefinitionId": "simple-user-task", "variables": [{"name": "orderId", "value": "\"order-1\""}]}
```

## Cancel

### cancel pi cancels the running instance

```sh
c8 cancel pi {{piKey}}
```

```expect contains
✓ Process instance {{piKey}} cancelled
```

### get pi shows it as terminated

```sh
c8 get pi {{piKey}} --json
```

retry: 60s

```expect json
{"processInstanceKey": "{{piKey}}", "state": "TERMINATED"}
```

### cancel pi fails for an instance that is no longer running

```sh
c8 cancel pi {{piKey}}
```

exit: 1

```expect contains stderr
✗ Failed to cancel process instance
```

## Migrate

### Deploy the migration target first, so v1 is always a new version

The batch migration selects every active instance of the v1 definition. An
unchanged redeployment reuses the latest definition, so if v1 were already the
latest, instances left by an earlier run would join the batch.

```sh
c8 deploy migration/migration-v2.bpmn --json
```

```expect json
[{"ID": "migration-process"}]
```

### Deploy the migration source (v1)

```sh
c8 deploy migration/migration-v1.bpmn --json
```

capture: sourceKey = json:0.Key

```expect json
[{"ID": "migration-process"}]
```

### Start an instance on v1

```sh
c8 create pi --id migration-process
```

capture: migrateKey = regex:Process instance created \[Key: (\d+)\]

```expect contains
✓ Process instance created [Key: {{*}}]
```

### Start a second instance on v1

```sh
c8 create pi --id migration-process
```

capture: rejectKey = regex:Process instance created \[Key: (\d+)\]

```expect contains
✓ Process instance created [Key: {{*}}]
```

### Deploy the migration target (v2)

```sh
c8 deploy migration/migration-v2.bpmn --json
```

capture: targetKey = json:0.Key

```expect json
[{"ID": "migration-process"}]
```

### migrate pi moves the instance to v2

```sh
c8 migrate pi {{migrateKey}} --targetProcessDefinitionKey {{targetKey}} --map Task_Review=Task_ReviewV2
```

```expect contains
Process instance {{migrateKey}} migrated to process definition {{targetKey}}
```

### get pi shows the new definition

```sh
c8 get pi {{migrateKey}} --json
```

retry: 60s

```expect json
{"processInstanceKey": "{{migrateKey}}", "processDefinitionKey": "{{targetKey}}"}
```

### migrate pi reports the cluster's rejection of an unknown element

```sh
c8 migrate pi {{rejectKey}} --targetProcessDefinitionKey {{targetKey}} --map Task_DoesNotExist=Task_ReviewV2
```

exit: 1

```expect contains stderr
Task_DoesNotExist
```

### The remaining v1 instance is indexed before the batch

The batch selects instances through the search index.

```sh
c8 get pi {{rejectKey}} --json
```

retry: 60s

```expect json
{"processInstanceKey": "{{rejectKey}}", "processDefinitionKey": "{{sourceKey}}"}
```

### The batch's instances are in the process-instance search index

The batch selects its instances with a process-instance search; an instance
that is not indexed yet is silently left out.

```sh
c8 list pi --processDefinitionKey {{sourceKey}} --state ACTIVE --json
```

retry: 60s

```expect json
[{"Key": "{{rejectKey}}"}]
```

### migrate pi --processDefinitionKey starts a batch migration

```sh
c8 migrate pi --processDefinitionKey {{sourceKey}} --targetProcessDefinitionKey {{targetKey}} --map Task_Review=Task_ReviewV2
```

capture: migrateBatchKey = regex:\[Key: (\d+)\]

```expect contains
Batch migration operation created for active instances of process definition {{sourceKey}}
```

### The batch migration completed and covered one instance

A batch that matched no instances completes with zero operations.

```sh
c8 cluster-api batch-operation get {{migrateBatchKey}}
```

retry: 60s

```expect json
{"batchOperationKey": "{{migrateBatchKey}}", "state": "COMPLETED", "operationsTotalCount": 1, "operationsFailedCount": 0}
```

### The batch migrated the remaining instance to v2

```sh
c8 get pi {{rejectKey}} --json
```

retry: 60s

```expect json
{"processInstanceKey": "{{rejectKey}}", "processDefinitionKey": "{{targetKey}}"}
```

## Modify

### Deploy the modification process

```sh
c8 deploy modification/modification.bpmn --json
```

capture: modDefKey = json:0.Key

```expect json
[{"ID": "modification-process"}]
```

### Start an instance

```sh
c8 create pi --id modification-process
```

capture: modKey = regex:Process instance created \[Key: (\d+)\]

```expect contains
✓ Process instance created [Key: {{*}}]
```

### modify pi --activate activates another element

```sh
c8 modify pi {{modKey}} --activate Task_B --operationReference 42
```

```expect contains
Process instance {{modKey}} modified
```

### modify pi --instructions applies JSON instructions

```sh
c8 modify pi {{modKey}} --instructions '{"activateInstructions":[{"elementId":"Task_B","variableInstructions":[{"variables":{"modifiedBy":"c8ctl"}}]}]}'
```

```expect contains
Process instance {{modKey}} modified
```

### modify pi reports the cluster's rejection of an unsupported activation

```sh
c8 modify pi {{modKey}} --activate StartEvent_1
```

exit: 1

```expect contains stderr
StartEvent_1
```

### Deploy another version of the batch modification process

The batch selects every active instance of a definition, and an unchanged
redeployment reuses the definition, so instances left by an earlier run (or
the integration tests) would join the batch. Deploying different content
first makes the next deployment a new version that only this run's instance
uses.

```sh
c8 deploy modification/modification-batch-new-version.bpmn --json
```

```expect json
[{"ID": "modification-batch-process"}]
```

### Deploy the batch modification process

`modification-batch-process` waits at `Task_A`, and nothing else activates
`Task_B`, so the batch's move is the only way to reach it. The content differs
from the latest version, so this is a new definition.

```sh
c8 deploy modification/modification-batch.bpmn --json
```

capture: batchDefKey = json:0.Key

```expect json
[{"ID": "modification-batch-process"}]
```

### Start an instance for the batch

```sh
c8 create pi --id modification-batch-process
```

capture: batchModKey = regex:Process instance created \[Key: (\d+)\]

```expect contains
✓ Process instance created [Key: {{*}}]
```

### The instance and its Task_A are indexed before the batch

The batch selects instances through the search index; user tasks are indexed
separately.

```sh
c8 list ut --processInstanceKey {{batchModKey}} --state CREATED --json
```

retry: 60s

```expect json
[{"Name": "Task A", "Process Instance": "{{batchModKey}}"}]
```

### The batch's instance is in the process-instance search index

The batch selects its instances with a process-instance search, which is
indexed separately from user tasks; an instance that is not indexed yet is
silently left out.

```sh
c8 list pi --processDefinitionKey {{batchDefKey}} --state ACTIVE --json
```

retry: 60s

```expect json
[{"Key": "{{batchModKey}}"}]
```

```expect json-length
1
```

### modify pi --processDefinitionKey starts a batch modification

```sh
c8 modify pi --processDefinitionKey {{batchDefKey}} --move Task_A=Task_B
```

capture: modifyBatchKey = regex:\[Key: (\d+)\]

```expect contains
Batch modification operation created for active instances of process definition {{batchDefKey}}
```

### The batch modification completed and covered one instance

A batch that matched no instances completes with zero operations.

```sh
c8 cluster-api batch-operation get {{modifyBatchKey}}
```

retry: 60s

```expect json
{"batchOperationKey": "{{modifyBatchKey}}", "state": "COMPLETED", "operationsTotalCount": 1, "operationsFailedCount": 0}
```

### The batch moved the token from Task_A to Task_B

```sh
c8 list ut --processInstanceKey {{batchModKey}} --state CREATED --json
```

retry: 60s

```expect json
[{"Name": "Task B", "Process Instance": "{{batchModKey}}"}]
```

```expect not-contains
Task A
```

## Newer cluster versions

### manual: Business ID (Camunda 8.9+)

On a Camunda 8.9+ cluster:

```sh
c8 create pi --id simple-user-task --businessId order-123
```

Then `c8 list pi --businessId order-123` and `c8 list pi --state any --businessId order-123`
list the instance with `order-123` in the Business ID column, and
`c8 await pi --id simple-process --businessId claim-456` completes with
`"businessId": "claim-456"` in its result.

### manual: single-instance move and terminate by element ID (Camunda 8.9+)

On a Camunda 8.9+ cluster, with an instance of `modification-process` waiting
at `Task_A`:

```sh
c8 modify pi <key> --move Task_A=Task_B
```

The instance then waits at `Task_B` only (`c8 list ut --state any --processInstanceKey <key>`).
`c8 modify pi <key> --terminate Task_B` on another such instance (after
`--activate Task_B`) leaves it waiting only at `Task_A`.

### manual: suspend and resume an instance (Camunda 8.10+)

On a Camunda 8.10+ cluster, with an instance of `simple-user-task`:

```sh
c8 suspend pi <key>
```

prints `✓ Process instance <key> suspended`, and `c8 get pi <key>` shows it
suspended. `c8 resume pi <key>` prints `✓ Process instance <key> resumed` and
the instance is active again. Both fail with exit code 1 on Camunda 8.8 and
8.9.
