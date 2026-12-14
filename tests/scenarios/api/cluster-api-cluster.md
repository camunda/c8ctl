---
cluster: true
fixtures: simple.bpmn
---

# cluster-api against a cluster

Generated `cluster-api` commands send real requests and print the response as
JSON; failures print the cluster's message and exit with 1.
`cluster-api refresh --from-cluster` builds the catalog from the spec the
connected cluster serves.

Prerequisites: a disposable cluster (`C8CTL_INTEGRATION=1`,
`CAMUNDA_BASE_URL`). The fixture `simple.bpmn` (process id `simple-process`)
is deployed and started so that a search finds something.

## Phase 1: requests

### Deploy and start an instance

```sh
c8 run simple.bpmn
```

capture: piKey = regex:\[Key: (\d+)\]

```expect contains
Process instance created
```

### A get returns the object as JSON

```sh
c8 cluster-api process-instance get {{piKey}}
```

retry: 60s

```expect json
{"processInstanceKey": "{{piKey}}", "processDefinitionId": "simple-process"}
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

## Phase 2: refresh from the cluster

### --from-cluster reads the served spec

```sh
c8 cluster-api refresh --from-cluster
```

```expect contains
cluster-api catalog refreshed from
```

### The refreshed catalog still runs requests

```sh
c8 cluster-api process-instance get {{piKey}}
```

```expect json
{"processInstanceKey": "{{piKey}}"}
```

### --reset restores the SDK catalog

```sh
c8 cluster-api refresh --reset
```

```expect contains
the SDK catalog is in use again
```
