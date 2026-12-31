---
cluster: true
fixtures: deploy-scenario, deploy-scenario-redeploy, invalid-process.bpmn, simple-user-task.bpmn
---

# Deploy, run and delete against a cluster

The resource lifecycle: deploy a single BPMN file, then a directory with a
BPMN process, a DMN decision and a form (`.c8ignore` keeps `drafts/` out),
start an instance with variables, and delete the deployed resources again.
The keys change on every run, so the steps capture them.

Prerequisites: a disposable cluster (`C8CTL_INTEGRATION=1`,
`CAMUNDA_BASE_URL`). The fixture directory `deploy-scenario` (process
`scenario-order`, decision requirements `scenario-approval` with decision
`scenario_approval_decision`, form `scenario-order-form`) and
`invalid-process.bpmn` (rejected by the engine) and `deploy-scenario-redeploy` (a changed `scenario-order`) are copied into the working
directory.

The integration matrix runs this file on Camunda 8.8, 8.9 and 8.10
(https://github.com/camunda/c8ctl/issues/1290).

## Phase 1: deploy

### Deploy a single BPMN file

```sh
c8 deploy deploy-scenario/order.bpmn
```

```expect contains
✓ Deployment successful [Key: {{*}}]
```

```expect contains
File{{*}}| Type{{*}}| ID{{*}}| Version{{*}}| Key
```

```expect contains
order.bpmn{{*}}| Process{{*}}| scenario-order
```

### Deploy a directory with BPMN, DMN and a form

```sh
c8 deploy deploy-scenario
```

capture: formKey = regex:\|\s*Form\s*\|\s*scenario-order-form\s*\|\s*\d+\s*\|\s*(\d+)
capture: drdKey = regex:\|\s*Decision Requirements\s*\|\s*scenario-approval\s*\|\s*\d+\s*\|\s*(\d+)

```expect contains
✓ Deployment successful
```

```expect contains
| Decision{{*}}| scenario_approval_decision
```

```expect contains
| Form{{*}}| scenario-order-form
```

```expect contains
| Process{{*}}| scenario-order
```

```expect not-contains
draft
```

### JSON output lists the deployed resources

```sh
c8 deploy deploy-scenario/order.bpmn --json
```

```expect json
[{"Type": "Process", "ID": "scenario-order"}]
```

```expect contains stderr
"message":"Deployment successful"
```

### The engine rejects an invalid BPMN file

```sh
c8 deploy invalid-process.bpmn
```

exit: 1

```expect contains stderr
✗ Deployment failed
```

```expect contains stderr
INVALID_ARGUMENT
```

## Phase 2: run

### Run starts an instance with variables

`simple-user-task.bpmn` waits at a user task, so the instance stays active
until the steps below check its variables and cancel it (a completed instance
can be removed by history cleanup before the check runs).

```sh
c8 run simple-user-task.bpmn --variables '{"orderId":"A-1"}'
```

capture: piKey = regex:Process instance created \[Key: (\d+)\]

```expect contains
✓ Process instance created [Key: {{*}}]
```

### The instance has the variables

```sh
c8 get pi {{piKey}} --variables --json
```

retry: 60s

```expect json
{"processInstanceKey": "{{piKey}}", "processDefinitionId": "simple-user-task", "variables": [{"name": "orderId", "value": "\"A-1\""}]}
```

### Cancel the waiting instance

```sh
c8 cancel pi {{piKey}}
```

```expect contains
cancelled
```

### Run in JSON mode reports the instance key on stdout

```sh
c8 run deploy-scenario/order.bpmn --json
```

```expect json
{"status": "success", "message": "Process instance created", "key": "{{*}}"}
```

```expect not-contains
Deployment successful
```

```expect contains stderr
"message":"Deployment successful"
```

### Run reports a rejected deployment

```sh
c8 run invalid-process.bpmn
```

exit: 1

```expect contains stderr
✗ Failed to run
```

```expect contains stderr
INVALID_ARGUMENT
```

### manual: --businessId sets the Business ID (Camunda 8.9+)

```sh
c8 run deploy-scenario/order.bpmn --businessId order-123
```

On Camunda 8.9 or later the instance is created, and
`c8 list pi --state any --businessId order-123` lists it. (Not automated: the
integration matrix includes Camunda 8.8, which has no Business IDs.)

## Phase 3: delete

### Delete the form by its resource key

```sh
c8 delete resource {{formKey}}
```

```expect contains
✓ Resource {{formKey}} deleted
```

### Delete the decision requirements by their resource key

```sh
c8 delete resource {{drdKey}}
```

```expect contains
✓ Resource {{drdKey}} deleted
```

### Without --yes a non-interactive deletion is refused

Searches are eventually consistent, so the step is retried until the
definition is found.

```sh
c8 delete pd --processDefinitionId scenario-order
```

retry: 60s

exit: 1

```expect contains stderr
Refusing to delete without confirmation in a non-interactive session. Pass --yes to confirm.
```

### Delete every version of the process

`--yes` confirms the deletion.

```sh
c8 delete pd --processDefinitionId scenario-order --yes
```

```expect contains
scenario-order
```

```expect contains
deleted
```

### A resource that does not exist

```sh
c8 delete resource 1
```

exit: 1

```expect contains stderr
✗ Failed to delete resource
```

### No instance can be started from the deleted process

Deleted definitions can stay searchable (without `--deleteHistory`), so the
runtime deletion is checked by starting an instance by process ID.

```sh
c8 create pi --id scenario-order
```

retry: 60s

exit: 1

```expect contains stderr
scenario-order
```

### Deploy a new version of the deleted process

The versions deleted above stay searchable (without `--deleteHistory`).

```sh
c8 deploy deploy-scenario-redeploy/order.bpmn
```

```expect contains
order.bpmn{{*}}| Process{{*}}| scenario-order
```

### Deleting by process ID skips the deleted versions and deletes the new one

```sh
c8 delete pd --processDefinitionId scenario-order --yes
```

retry: 60s

```expect contains
already deleted
```

```expect contains
| deleted
```

### No instance can be started from the redeployed process

```sh
c8 create pi --id scenario-order
```

retry: 60s

exit: 1

```expect contains stderr
scenario-order
```

### No definitions match a process ID that was never deployed

```sh
c8 delete pd --processDefinitionId scenario-never-deployed
```

```expect contains
No process definitions found for process ID 'scenario-never-deployed'
```

### manual: --deleteHistory removes the history too (Camunda 8.9+)

```sh
c8 delete resource <key> --deleteHistory
```

On Camunda 8.9 or later the result depends on the resource:

- Decision requirements: the output is
  `Resource <key> deleted; history cleanup batch operation <key>`, and the
  batch operation (`c8 cluster-api batch-operation get <key>`) completes.
- Process definition: the output may be just `Resource <key> deleted`, with no
  batch key — the cluster deletes the history once the running instances have
  finished. Check that the definition's instances finish and that its history
  (its process instances in `c8 list pi --state any`) eventually disappears.
- Form: the flag is ignored.

(Not automated: the integration matrix includes Camunda 8.8.)
