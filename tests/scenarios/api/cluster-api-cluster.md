---
cluster: true
fixtures: simple-user-task.bpmn
---

# cluster-api against a cluster

Generated `cluster-api` commands send real requests and print the response as
JSON; failures print the cluster's message and exit with 1.
(`cluster-api refresh --from-cluster` is not run here: the CI cluster redirects
its OpenAPI document to its `/admin/setup` page.)

Prerequisites: a disposable cluster (`C8CTL_INTEGRATION=1`,
`CAMUNDA_BASE_URL`). The fixture `simple-user-task.bpmn` (process id
`simple-user-task`) is deployed and started; its instance waits at a user task,
so it stays ACTIVE (and is not removed by a short history TTL) until the
scenario cancels it at the end.

The integration matrix runs this file on Camunda 8.8, 8.9 and 8.10
(https://github.com/camunda/c8ctl/issues/1290).

## Phase 1: requests

### Deploy and start an instance

```sh
c8 run simple-user-task.bpmn
```

capture: piKey = regex:Process instance created \[Key: (\d+)\]

```expect contains
Process instance created
```

### A get returns the object as JSON

```sh
c8 cluster-api process-instance get {{piKey}}
```

retry: 60s

```expect json
{"processInstanceKey": "{{piKey}}", "processDefinitionId": "simple-user-task"}
```

### A search takes its filter from --body

```sh
c8 cluster-api process-instances search --body '{"filter":{"processInstanceKey":"{{piKey}}"}}'
```

retry: 60s

```expect json
{"items": [{"processInstanceKey": "{{piKey}}"}]}
```

### An unknown key is not found

```sh
c8 cluster-api process-instance get 2251799813685249 --json
```

exit: 1

```expect contains stderr
"status":"error"{{*}}"code":"not-found"{{*}}"problem":{{*}}"status":404
```

### A rejected body fails with exit 1

```sh
c8 cluster-api process-instances search --body '{"filter":{"noSuchField":1}}' --json
```

exit: 1

```expect contains stderr
"status":"error"{{*}}"code":"request-rejected"{{*}}"problem":{{*}}"status":400
```

## Cleanup

### Cancel the instance

```sh
c8 cancel pi {{piKey}}
```

```expect contains
cancelled
```
