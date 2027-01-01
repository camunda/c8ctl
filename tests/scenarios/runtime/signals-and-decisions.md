---
cluster: true
fixtures: runtime
---

# Signals and decisions

c8ctl has no curated commands for signals and decisions: broadcasting a signal
and evaluating a decision go through the generated commands
`c8 cluster-api signal broadcast` and `c8 cluster-api decision evaluate`.

Prerequisites: a disposable cluster. `runtime/runtime-signal.bpmn` (process
`scenario-runtime-signal`) starts on the signal `scenario-runtime-signal` and
waits on a user task. `runtime/runtime-decision.dmn` has the decision
`scenario-runtime-decision`, which approves (`true`) amounts below 1000.

### Deploy the signal process and the decision

```sh
c8 deploy runtime/runtime-signal.bpmn runtime/runtime-decision.dmn
```

capture: runId = regex:Deployment successful \[Key: (\d+)\]

```expect contains
Deployment successful
```

```expect contains
scenario-runtime-decision
```

The integration matrix runs this file on Camunda 8.8, 8.9 and 8.10
(https://github.com/camunda/c8ctl/issues/1290).

## Signals

### Broadcast the signal

The broadcast carries this run's deployment key as `runId`, so the next step
finds the instance this run started, not one left over from an earlier run.

```sh
c8 cluster-api signal broadcast --body '{"signalName":"scenario-runtime-signal","variables":{"runId":"{{runId}}"}}'
```

```expect contains
signalKey
```

### The signal started an instance with this run's id

```sh
c8 search variable --name runId --value '"{{runId}}"' --json
```

retry: 60s
capture: signalPi = json:0.Process Instance

```expect json
[{"Name": "runId", "Value": "\"{{runId}}\""}]
```

### The started instance is active

```sh
c8 get pi {{signalPi}} --json
```

retry: 30s

```expect json
{"processInstanceKey": "{{signalPi}}", "processDefinitionId": "scenario-runtime-signal", "state": "ACTIVE"}
```

### Clean up: cancel the started instance

```sh
c8 cancel pi {{signalPi}}
```

### Search by process definition lists the started instance

```sh
c8 list pi --state any --processDefinitionId scenario-runtime-signal --json
```

retry: 60s

```expect contains
{{signalPi}}
```

### A signal needs a name

```sh
c8 cluster-api signal broadcast --body '{}'
```

exit: 1

```expect contains stderr
signalName
```

## Decisions

### Evaluate the decision for a small amount

```sh
c8 cluster-api decision evaluate --body '{"decisionDefinitionId":"scenario-runtime-decision","variables":{"amount":250}}'
```

retry: 30s

```expect json
{"decisionDefinitionId": "scenario-runtime-decision", "output": "true"}
```

### Evaluate the decision for a large amount

```sh
c8 cluster-api decision evaluate --body '{"decisionDefinitionId":"scenario-runtime-decision","variables":{"amount":5000}}'
```

```expect json
{"decisionDefinitionId": "scenario-runtime-decision", "output": "false"}
```

### An unknown decision fails

```sh
c8 cluster-api decision evaluate --body '{"decisionDefinitionId":"scenario-runtime-no-such-decision","variables":{}}'
```

exit: 1

```expect contains stderr
scenario-runtime-no-such-decision
```
