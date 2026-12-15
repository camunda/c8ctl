---
cluster: true
fixtures: simple.bpmn
---

# Deploy, run and get a process instance

The basic development loop against a cluster: deploy a BPMN file, start an
instance of it, and read that instance back by its key. The key changes on
every run, so the `run` step captures it as `{{piKey}}` and the `get` step uses
it.

Prerequisites: a disposable cluster (`C8CTL_INTEGRATION=1`,
`CAMUNDA_BASE_URL`). The fixture `simple.bpmn` (process id `simple-process`) is
copied into the scenario's working directory.

### Deploy the process

```sh
c8 deploy simple.bpmn
```

```expect contains
Deployment successful
```

```expect contains
simple-process
```

### Run starts an instance and prints its key

```sh
c8 run simple.bpmn
```

capture: piKey = regex:Process instance created \[Key: (\d+)\]

```expect contains
✓ Process instance created [Key: {{*}}]
```

### Get the instance by its key

Searches are eventually consistent, so the step is retried until the instance
is visible.

```sh
c8 get pi {{piKey}} --json
```

retry: 60s

```expect json
{"processInstanceKey": "{{piKey}}", "processDefinitionId": "simple-process"}
```
